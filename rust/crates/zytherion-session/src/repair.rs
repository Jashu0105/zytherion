#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use serde_json::json;

use crate::types::{
    LlmMessage, MessageBlock, MessageRole, SessionEvent, SessionSeq, SurfaceOp, ToolResultSource,
};

pub const TOOL_NOT_STARTED: &str = "TOOL_NOT_STARTED";
pub const TOOL_OUTCOME_UNKNOWN: &str = "TOOL_OUTCOME_UNKNOWN";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenTurnCloseCause {
    Interrupted,
    Forked,
}

impl OpenTurnCloseCause {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Interrupted => "interrupted",
            Self::Forked => "forked",
        }
    }
}

#[derive(Debug, Clone)]
struct PendingToolCall {
    turn: u64,
    step: u64,
    call_seq: Option<SessionSeq>,
}

/// Stateful tracker for unanswered assistant tool requests within an open turn/step.
pub struct ToolCallRecovery {
    cause: OpenTurnCloseCause,
    pending_calls: BTreeMap<String, (usize, PendingToolCall)>,
    next_order: usize,
    last: Option<(SessionSeq, i64)>,
}

impl ToolCallRecovery {
    pub fn new(cause: OpenTurnCloseCause) -> Self {
        Self {
            cause,
            pending_calls: BTreeMap::new(),
            next_order: 0,
            last: None,
        }
    }

    pub fn observe(&mut self, event: &SessionEvent) {
        self.last = Some((event.seq, event.time));
        match event.event_type.as_str() {
            "turn/start" | "turn/end" | "step/end" => {
                self.pending_calls.clear();
            }
            "assistant/message" => {
                let turn = event.data.get("turn").and_then(|v| v.as_u64()).unwrap_or(0);
                let step = event.data.get("step").and_then(|v| v.as_u64()).unwrap_or(0);
                if let Some(msg_val) = event.data.get("message") {
                    if let Ok(msg) = serde_json::from_value::<LlmMessage>(msg_val.clone()) {
                        for block in msg.content {
                            if let MessageBlock::ToolCall { id, .. } = block {
                                let ord = self.next_order;
                                self.next_order += 1;
                                self.pending_calls.insert(
                                    id,
                                    (
                                        ord,
                                        PendingToolCall {
                                            turn,
                                            step,
                                            call_seq: None,
                                        },
                                    ),
                                );
                            }
                        }
                    }
                }
            }
            "tool/call" => {
                if let Some(call_id) = event.data.get("callId").and_then(|v| v.as_str()) {
                    if let Some((_, entry)) = self.pending_calls.get_mut(call_id) {
                        entry.call_seq = Some(event.seq);
                    }
                }
            }
            "tool/result" => {
                if matches!(event.surface_op, Some(SurfaceOp::Append(_))) {
                    let turn = event.data.get("turn").and_then(|v| v.as_u64()).unwrap_or(0);
                    let step = event.data.get("step").and_then(|v| v.as_u64()).unwrap_or(0);
                    let call_id = event
                        .data
                        .get("message")
                        .and_then(|m| m.get("toolCallId").or_else(|| m.get("source").and_then(|s| s.get("callId"))))
                        .and_then(|v| v.as_str());
                    if let Some(cid) = call_id {
                        let matches_scope = self
                            .pending_calls
                            .get(cid)
                            .is_some_and(|(_, e)| e.turn == turn && e.step == step);
                        if matches_scope {
                            self.pending_calls.remove(cid);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// Generate synthetic `tool/result` error events in assistant call order.
    pub fn results(&self) -> Vec<SessionEvent> {
        let Some((last_seq, time)) = self.last else {
            return Vec::new();
        };
        let mut items: Vec<_> = self.pending_calls.iter().collect();
        items.sort_by_key(|(_, (ord, _))| *ord);

        let mut seq = last_seq.0 + 1;
        let mut out = Vec::with_capacity(items.len());

        for (call_id, (_, pending)) in items {
            let started = pending.call_seq.is_some();
            let text = match (self.cause, started) {
                (OpenTurnCloseCause::Interrupted, true) => {
                    "The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly."
                }
                (OpenTurnCloseCause::Interrupted, false) => {
                    "The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed."
                }
                (OpenTurnCloseCause::Forked, true) => {
                    "The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics."
                }
                (OpenTurnCloseCause::Forked, false) => {
                    "The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics."
                }
            };

            let msg = LlmMessage {
                id: Some(format!("{}-tool-result-{call_id}-{seq}", self.cause.as_str())),
                role: MessageRole::Tool,
                content: vec![MessageBlock::Text {
                    text: text.to_string(),
                }],
                tool_call_id: Some(call_id.clone()),
                is_error: Some(true),
                source: Some(ToolResultSource {
                    kind: "tool".into(),
                    call_id: call_id.clone(),
                }),
            };

            out.push(SessionEvent {
                event_type: "tool/result".into(),
                seq: SessionSeq(seq),
                time,
                data: json!({
                    "turn": pending.turn,
                    "step": pending.step,
                    "message": msg,
                    "error": if started {
                        json!({ "name": "ToolOutcomeUnknownError", "code": TOOL_OUTCOME_UNKNOWN })
                    } else {
                        json!({ "name": "ToolNotStartedError", "code": TOOL_NOT_STARTED })
                    }
                }),
                surface_op: Some(SurfaceOp::append()),
                source_event_seqs: pending.call_seq.map(|s| vec![s]),
                ignorable: None,
            });
            seq += 1;
        }

        out
    }
}

/// Produce deterministic synthetic events to close any open tail turn/step and dangling tool calls.
pub fn open_turn_closers(events: &[SessionEvent], cause: OpenTurnCloseCause) -> Vec<SessionEvent> {
    let mut open_turn: Option<u64> = None;
    let mut open_step: Option<u64> = None;
    let mut recovery = ToolCallRecovery::new(cause);

    for ev in events {
        recovery.observe(ev);
        match ev.event_type.as_str() {
            "turn/start" => {
                open_turn = ev.data.get("turn").and_then(|v| v.as_u64());
                open_step = None;
            }
            "turn/end" => {
                open_turn = None;
                open_step = None;
            }
            "step/start" => {
                open_step = ev.data.get("step").and_then(|v| v.as_u64());
            }
            "step/end" => {
                open_step = None;
            }
            _ => {}
        }
    }

    let (Some(turn), Some(last)) = (open_turn, events.last()) else {
        return Vec::new();
    };

    let mut closers = recovery.results();
    let mut seq = last.seq.0 + closers.len() as u64 + 1;
    let time = last.time;

    if let Some(step) = open_step {
        closers.push(SessionEvent {
            event_type: "step/end".into(),
            seq: SessionSeq(seq),
            time,
            data: json!({ "turn": turn, "step": step }),
            surface_op: None,
            source_event_seqs: None,
            ignorable: None,
        });
        seq += 1;
    }

    closers.push(SessionEvent {
        event_type: "turn/end".into(),
        seq: SessionSeq(seq),
        time,
        data: json!({ "turn": turn, "reason": { "kind": cause.as_str() } }),
        surface_op: None,
        source_event_seqs: None,
        ignorable: None,
    });

    closers
}

pub fn interrupted_turn_closers(events: &[SessionEvent]) -> Vec<SessionEvent> {
    open_turn_closers(events, OpenTurnCloseCause::Interrupted)
}

/// Build an inherited fork seed cutting at `boundary`, adding `session/end-seed` + forked tail closers.
pub fn build_fork_seed(events: &[SessionEvent], boundary: SessionSeq) -> Vec<SessionEvent> {
    let end = (boundary.0 as usize + 1).min(events.len());
    let mut prefix = events[..end].to_vec();
    if let Some(last) = prefix.last() {
        prefix.push(SessionEvent {
            event_type: "session/end-seed".into(),
            seq: SessionSeq(last.seq.0 + 1),
            time: last.time,
            data: json!({ "inherited": true }),
            surface_op: None,
            source_event_seqs: None,
            ignorable: None,
        });
    }
    let closers = open_turn_closers(&prefix, OpenTurnCloseCause::Forked);
    prefix.extend(closers);
    prefix
}
