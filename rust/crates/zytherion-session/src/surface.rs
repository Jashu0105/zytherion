#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use serde_json::Value;

use crate::error::SessionError;
use crate::types::{
    is_surface_eligible_type, known_session_event_types, LlmMessage, MessageRole, SessionEvent,
    SessionSeq, SurfaceOp,
};

/// Plugin-extensible message projection (`image/offload`, etc.).
pub trait SessionMessageProjection: Send + Sync {
    fn event_type(&self) -> &'static str;
    fn project(
        &self,
        event: &SessionEvent,
        projected: &HashMap<SessionSeq, LlmMessage>,
        events: &[SessionEvent],
    ) -> Result<HashMap<SessionSeq, LlmMessage>, SessionError>;
}

/// Ordered model-visible surface view over the append-only session event log.
#[derive(Debug, Clone, Default)]
pub struct SessionSurface {
    pub nodes: Vec<SessionSeq>,
    pub replace_generation: u64,
    pub content_generation: u64,
    pub projected_messages: HashMap<SessionSeq, LlmMessage>,
}

/// Maintains incremental `SessionSurface` fold + fail-closed event schema checks.
#[derive(Default)]
pub struct SurfaceManager {
    surface: SessionSurface,
    projections: BTreeMap<String, Arc<dyn SessionMessageProjection>>,
}

impl SurfaceManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_projection(&mut self, projection: Arc<dyn SessionMessageProjection>) {
        self.projections
            .insert(projection.event_type().to_string(), projection);
    }

    pub fn surface(&self) -> &SessionSurface {
        &self.surface
    }

    /// Validate event vocabulary, `surfaceOp`, developer tool-change framing, and apply onto the surface.
    pub fn apply_event(
        &mut self,
        event: &SessionEvent,
        prior_events: &[SessionEvent],
    ) -> Result<(), SessionError> {
        let known = known_session_event_types();
        if !known.contains(event.event_type.as_str()) {
            if event.ignorable == Some(true) {
                return Ok(());
            }
            return Err(SessionError::UnknownRequiredEventType(
                event.event_type.clone(),
            ));
        }

        validate_session_event_data(event)?;

        if is_surface_eligible_type(&event.event_type) {
            let op = event.surface_op.as_ref().ok_or_else(|| SessionError::InvalidEvent {
                seq: event.seq.0,
                message: format!("surface-eligible event '{}' requires surfaceOp", event.event_type),
            })?;

            match op {
                SurfaceOp::Append(_) => {
                    self.surface.nodes.push(event.seq);
                    self.surface.content_generation += 1;
                }
                SurfaceOp::Replace(rep) => {
                    if rep.start_seq > rep.end_seq {
                        return Err(SessionError::InvalidEvent {
                            seq: event.seq.0,
                            message: "replace surfaceOp startSeq > endSeq".into(),
                        });
                    }
                    let start_pos = self
                        .surface
                        .nodes
                        .iter()
                        .position(|s| *s == rep.start_seq)
                        .ok_or_else(|| SessionError::InvalidEvent {
                            seq: event.seq.0,
                            message: format!("replace startSeq {} not on surface", rep.start_seq.0),
                        })?;
                    let end_pos = self
                        .surface
                        .nodes
                        .iter()
                        .position(|s| *s == rep.end_seq)
                        .ok_or_else(|| SessionError::InvalidEvent {
                            seq: event.seq.0,
                            message: format!("replace endSeq {} not on surface", rep.end_seq.0),
                        })?;
                    if start_pos > end_pos {
                        return Err(SessionError::InvalidEvent {
                            seq: event.seq.0,
                            message: "replace range out of surface order".into(),
                        });
                    }
                    self.surface
                        .nodes
                        .splice(start_pos..=end_pos, std::iter::once(event.seq));
                    self.surface.replace_generation += 1;
                    self.surface.content_generation += 1;
                }
            }
        } else if event.surface_op.is_some() {
            return Err(SessionError::InvalidEvent {
                seq: event.seq.0,
                message: format!("non-surface event '{}' cannot carry surfaceOp", event.event_type),
            });
        }

        if let Some(proj) = self.projections.get(&event.event_type) {
            let updates = proj.project(event, &self.surface.projected_messages, prior_events)?;
            if !updates.is_empty() {
                for (seq, msg) in updates {
                    self.surface.projected_messages.insert(seq, msg);
                }
                self.surface.content_generation += 1;
            }
        }

        Ok(())
    }
}

/// Validates event-local framing matching `packages/core/session/src/surface.ts`.
pub fn validate_session_event_data(event: &SessionEvent) -> Result<(), SessionError> {
    if event.event_type == "assistant/message" && event.source_event_seqs.is_some() {
        return Err(SessionError::InvalidEvent {
            seq: event.seq.0,
            message: "assistant/message cannot carry sourceEventSeqs".into(),
        });
    }

    if is_surface_eligible_type(&event.event_type) {
        let msg_val = if event.event_type == "user/message" {
            &event.data
        } else {
            event.data.get("message").unwrap_or(&Value::Null)
        };
        if let Some(msg_obj) = msg_val.as_object() {
            let role = msg_obj.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if (event.event_type == "developer/message") != (role == "developer") {
                return Err(SessionError::InvalidEvent {
                    seq: event.seq.0,
                    message: "developer/message and developer role must occur together".into(),
                });
            }
        }
    }
    Ok(())
}

/// Derive the LLM wire message for a single surface event, or `None` if empty/non-surface.
pub fn derive_event_message(
    event: &SessionEvent,
    projected: &HashMap<SessionSeq, LlmMessage>,
) -> Option<LlmMessage> {
    if let Some(overridden) = projected.get(&event.seq) {
        return Some(overridden.clone());
    }

    let msg: LlmMessage = match event.event_type.as_str() {
        "user/message" => serde_json::from_value(event.data.clone()).ok()?,
        "system/message" | "developer/message" | "assistant/message" | "tool/result" => {
            let inner = event.data.get("message")?.clone();
            serde_json::from_value(inner).ok()?
        }
        _ => return None,
    };

    if matches!(
        msg.role,
        MessageRole::System | MessageRole::Developer | MessageRole::Assistant
    ) && msg.content.is_empty()
    {
        return None;
    }

    Some(msg)
}

/// Convenience fold deriving full active LLM messages from any slice of session events.
pub fn derive_messages_from_events(events: &[SessionEvent]) -> Result<Vec<LlmMessage>, SessionError> {
    let mut mgr = SurfaceManager::new();
    let mut by_seq = HashMap::new();
    for (idx, ev) in events.iter().enumerate() {
        if ev.seq.0 != idx as u64 {
            return Err(SessionError::InvalidEvent {
                seq: ev.seq.0,
                message: format!("expected contiguous seq {idx}"),
            });
        }
        mgr.apply_event(ev, &events[..idx])?;
        by_seq.insert(ev.seq, ev);
    }

    let mut out = Vec::new();
    for seq in &mgr.surface().nodes {
        if let Some(ev) = by_seq.get(seq) {
            if let Some(msg) = derive_event_message(ev, &mgr.surface().projected_messages) {
                out.push(msg);
            }
        }
    }
    Ok(out)
}
