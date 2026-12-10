#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use serde_json::Value;
use zytherion_session::{LlmMessage, MessageBlock, MessageRole};

use crate::types::{StreamChunk, TokenUsage};

#[derive(Debug, Clone)]
struct PartialToolCall {
    order: usize,
    id: String,
    name: String,
    arguments_buf: String,
}

/// Folds incremental `StreamChunk` deltas into finalized assistant `MessageBlock`s (`@deepseek-ai/dsh-llm` parity).
#[derive(Debug, Default)]
pub struct BlockAssembler {
    text_buf: String,
    reasoning_buf: String,
    tool_calls: BTreeMap<String, PartialToolCall>,
    next_tool_order: usize,
    pub usage: Option<TokenUsage>,
    pub finish_reason: Option<String>,
}

impl BlockAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &StreamChunk) {
        match chunk {
            StreamChunk::TextDelta { text } => self.text_buf.push_str(text),
            StreamChunk::ReasoningDelta { text } => self.reasoning_buf.push_str(text),
            StreamChunk::ToolCallStart { id, name } => {
                if !name.trim().is_empty() {
                    if let Some(existing) = self.tool_calls.get_mut(id) {
                        if existing.name.trim().is_empty() {
                            existing.name = name.clone();
                        }
                    } else {
                        let order = self.next_tool_order;
                        self.next_tool_order += 1;
                        self.tool_calls.insert(
                            id.clone(),
                            PartialToolCall {
                                order,
                                id: id.clone(),
                                name: name.clone(),
                                arguments_buf: String::new(),
                            },
                        );
                    }
                }
            }
            StreamChunk::ToolCallDelta { id, arguments_delta } => {
                if let Some(tc) = self.tool_calls.get_mut(id) {
                    tc.arguments_buf.push_str(arguments_delta);
                } else {
                    let order = self.next_tool_order;
                    self.next_tool_order += 1;
                    self.tool_calls.insert(
                        id.clone(),
                        PartialToolCall {
                            order,
                            id: id.clone(),
                            name: String::new(),
                            arguments_buf: arguments_delta.clone(),
                        },
                    );
                }
            }
            StreamChunk::ToolCallEnd { .. } => {}
            StreamChunk::Usage { usage } => {
                self.usage = Some(usage.clone());
            }
            StreamChunk::Finished { finish_reason } => {
                self.finish_reason = Some(finish_reason.clone());
            }
        }
    }

    /// Materialize immutable assistant `LlmMessage` preserving ordering: Reasoning -> Text -> ToolCalls.
    pub fn finalize(&self, message_id: Option<String>) -> LlmMessage {
        let mut content = Vec::new();
        if !self.reasoning_buf.is_empty() {
            content.push(MessageBlock::Reasoning {
                text: self.reasoning_buf.clone(),
                signature: None,
            });
        }
        if !self.text_buf.is_empty() {
            content.push(MessageBlock::Text {
                text: self.text_buf.clone(),
            });
        }
        let mut calls: Vec<&PartialToolCall> = self.tool_calls.values().collect();
        calls.sort_by_key(|c| c.order);
        for tc in calls {
            if tc.name.trim().is_empty() {
                continue;
            }
            let arguments = if tc.arguments_buf.trim().is_empty() {
                Value::Object(serde_json::Map::new())
            } else {
                serde_json::from_str::<Value>(&tc.arguments_buf)
                    .unwrap_or_else(|_| Value::String(tc.arguments_buf.clone()))
            };
            content.push(MessageBlock::ToolCall {
                id: tc.id.clone(),
                name: tc.name.clone(),
                arguments,
            });
        }

        LlmMessage {
            id: message_id,
            role: MessageRole::Assistant,
            content,
            tool_call_id: None,
            is_error: None,
            source: None,
        }
    }
}
