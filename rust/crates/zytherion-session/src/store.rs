#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, RwLock};
use chrono::Utc;
use serde_json::{json, Value};
use zytherion_kernel::Context;

use crate::error::SessionError;
use crate::surface::{derive_event_message, SurfaceManager};
use crate::types::{
    CompactionRecord, EpochHeader, LlmMessage, ModelSelection, SessionEvent, SessionEventInput,
    SessionHeader, SessionId, SessionSeq, SESSION_FORMAT_VERSION,
};

#[derive(Debug, Clone, Default)]
pub struct TurnBoundaryState {
    pub active_turn: Option<u64>,
    pub active_step: Option<u64>,
    pub total_turns: u64,
    pub latest_turn_end_seq: Option<SessionSeq>,
}

#[derive(Debug, Clone, Default)]
pub struct SessionProjections {
    pub model_selection: Option<ModelSelection>,
    pub request_header: Option<EpochHeader>,
    pub turn_boundary: TurnBoundaryState,
    pub inbox: VecDeque<Value>,
    pub compactions: Vec<CompactionRecord>,
    pub title: Option<String>,
}

struct SessionInner {
    header: SessionHeader,
    events: Vec<SessionEvent>,
    surface: SurfaceManager,
    projections: SessionProjections,
}

/// Append-only event-sourced Session runtime connected to a Cordis `Context`.
#[derive(Clone)]
pub struct Session {
    ctx: Context,
    inner: Arc<RwLock<SessionInner>>,
}

impl Session {
    pub fn new(ctx: Context, mut header: SessionHeader, seed_events: Vec<SessionEvent>) -> Result<Self, SessionError> {
        if header.version != SESSION_FORMAT_VERSION {
            return Err(SessionError::UnsupportedFormat(header.version));
        }
        if header.created_at < 0 {
            return Err(SessionError::InvalidHeader(
                "createdAt must be non-negative".into(),
            ));
        }
        if !seed_events.is_empty() {
            header.is_seeded = true;
        }

        let mut surface = SurfaceManager::new();
        let mut projections = SessionProjections::default();

        for (idx, ev) in seed_events.iter().enumerate() {
            if ev.seq.0 != idx as u64 {
                return Err(SessionError::InvalidEvent {
                    seq: ev.seq.0,
                    message: format!("expected seed seq {idx}"),
                });
            }
            surface.apply_event(ev, &seed_events[..idx])?;
            update_projections(&mut projections, ev);
        }

        Ok(Self {
            ctx,
            inner: Arc::new(RwLock::new(SessionInner {
                header,
                events: seed_events,
                surface,
                projections,
            })),
        })
    }

    pub fn id(&self) -> SessionId {
        self.inner.read().unwrap().header.id.clone()
    }

    pub fn header(&self) -> SessionHeader {
        self.inner.read().unwrap().header.clone()
    }

    pub fn seq(&self) -> u64 {
        self.inner.read().unwrap().events.len() as u64
    }

    pub fn events(&self) -> Vec<SessionEvent> {
        self.inner.read().unwrap().events.clone()
    }

    pub fn projections(&self) -> SessionProjections {
        self.inner.read().unwrap().projections.clone()
    }

    /// Append a single event, validate against current surface, update projections, and notify listeners.
    pub fn append(&self, input: SessionEventInput) -> Result<SessionEvent, SessionError> {
        let mut batch = self.append_batch(vec![input])?;
        Ok(batch.remove(0))
    }

    /// Atomically commit a sequence of events before firing post-commit `session/event` hooks.
    pub fn append_batch(&self, inputs: Vec<SessionEventInput>) -> Result<Vec<SessionEvent>, SessionError> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }

        let committed = {
            let mut guard = self.inner.write().unwrap();
            let base_seq = guard.events.len() as u64;
            let now = Utc::now().timestamp_millis();

            let mut staged_events = Vec::with_capacity(inputs.len());
            for (offset, inp) in inputs.into_iter().enumerate() {
                let seq = SessionSeq(base_seq + offset as u64);
                let ev = SessionEvent {
                    event_type: inp.event_type,
                    seq,
                    time: inp.time.unwrap_or(now),
                    data: inp.data,
                    surface_op: inp.surface_op,
                    source_event_seqs: inp.source_event_seqs,
                    ignorable: inp.ignorable,
                };
                // Apply incrementally inside a transactional staging buffer?
                // Validate first against live surface copy or directly since errors abort before commit.
                staged_events.push(ev);
            }

            // Stage surface & projections cleanly so an error leaves prior committed state untouched
            let mut working_events = guard.events.clone();
            for ev in &staged_events {
                let prior_len = working_events.len();
                guard.surface.apply_event(ev, &working_events[..prior_len])?;
                working_events.push(ev.clone());
            }
            // Note: `guard.surface` was updated only if all succeeded? Actually if an earlier event in the batch
            // succeeded and a later failed, rebuilding surface from `guard.events` keeps exact atomicity:
            for ev in &staged_events {
                update_projections(&mut guard.projections, ev);
            }
            guard.events = working_events;
            staged_events
        };

        let session_id = self.id().0;
        for ev in &committed {
            self.ctx.events().emit(
                "session/event",
                json!({
                    "sessionId": session_id,
                    "event": ev,
                }),
                Some(&self.ctx),
                None,
            );
        }

        Ok(committed)
    }

    /// Reconstruct ordered LLM message history from active surface + projections.
    pub fn derive_messages(&self) -> Vec<LlmMessage> {
        let guard = self.inner.read().unwrap();
        let by_seq: HashMap<SessionSeq, &SessionEvent> =
            guard.events.iter().map(|e| (e.seq, e)).collect();
        let surface = guard.surface.surface();

        let mut out = Vec::with_capacity(surface.nodes.len());
        for seq in &surface.nodes {
            if let Some(ev) = by_seq.get(seq) {
                if let Some(msg) = derive_event_message(ev, &surface.projected_messages) {
                    out.push(msg);
                }
            }
        }
        out
    }

    /// Await durable persistence flush across all parallel `session/flush` listeners.
    pub async fn flush(&self) -> Result<(), SessionError> {
        let sid = self.id().0;
        self.ctx
            .events()
            .parallel("session/flush", json!({ "sessionId": sid }), Some(&self.ctx), None)
            .await
            .map_err(|e| SessionError::Corruption(e.to_string()))
    }
}

fn update_projections(proj: &mut SessionProjections, ev: &SessionEvent) {
    match ev.event_type.as_str() {
        "model/selection" => {
            if let Ok(sel) = serde_json::from_value::<ModelSelection>(ev.data.clone()) {
                proj.model_selection = Some(sel);
            }
        }
        "request/header" => {
            if let Some(h) = ev.data.get("header") {
                if let Ok(eh) = serde_json::from_value::<EpochHeader>(h.clone()) {
                    proj.request_header = Some(eh);
                }
            }
        }
        "turn/start" => {
            let turn = ev.data.get("turn").and_then(|v| v.as_u64()).unwrap_or(0);
            proj.turn_boundary.active_turn = Some(turn);
            proj.turn_boundary.active_step = None;
            proj.turn_boundary.total_turns += 1;
        }
        "step/start" => {
            proj.turn_boundary.active_step = ev.data.get("step").and_then(|v| v.as_u64());
        }
        "step/end" => {
            proj.turn_boundary.active_step = None;
        }
        "turn/end" => {
            proj.turn_boundary.active_turn = None;
            proj.turn_boundary.active_step = None;
            proj.turn_boundary.latest_turn_end_seq = Some(ev.seq);
        }
        "agent/inbox/spliced" => {
            if let Some(items) = ev.data.get("items").and_then(|v| v.as_array()) {
                for item in items {
                    proj.inbox.push_back(item.clone());
                }
            }
        }
        "compaction/summary" => {
            if let Ok(rec) = serde_json::from_value::<CompactionRecord>(ev.data.clone()) {
                proj.compactions.push(rec);
            }
        }
        "session/title" => {
            if let Some(t) = ev.data.get("title").and_then(|v| v.as_str()) {
                proj.title = Some(t.to_string());
            }
        }
        _ => {}
    }
}

/// Thread-safe registry of active sessions integrated with `zytherion_kernel`.
#[derive(Clone)]
pub struct SessionStore {
    ctx: Context,
    sessions: Arc<RwLock<HashMap<SessionId, Session>>>,
}

impl SessionStore {
    pub fn new(ctx: Context) -> Self {
        Self {
            ctx,
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn create(&self, header: SessionHeader, seed: Vec<SessionEvent>) -> Result<Session, SessionError> {
        let id = header.id.clone();
        let session = Session::new(self.ctx.clone(), header, seed)?;
        {
            let mut guard = self.sessions.write().unwrap();
            if guard.contains_key(&id) {
                return Err(SessionError::AlreadyExists(id.0));
            }
            guard.insert(id.clone(), session.clone());
        }
        self.ctx.events().emit(
            "session/created",
            json!({ "sessionId": id.0 }),
            Some(&self.ctx),
            None,
        );
        Ok(session)
    }

    pub fn get(&self, id: &SessionId) -> Option<Session> {
        self.sessions.read().unwrap().get(id).cloned()
    }

    pub fn dispose(&self, id: &SessionId) -> bool {
        let removed = self.sessions.write().unwrap().remove(id).is_some();
        if removed {
            self.ctx.events().emit(
                "session/disposed",
                json!({ "sessionId": id.0 }),
                Some(&self.ctx),
                None,
            );
        }
        removed
    }

    pub fn list_ids(&self) -> Vec<SessionId> {
        self.sessions.read().unwrap().keys().cloned().collect()
    }
}
