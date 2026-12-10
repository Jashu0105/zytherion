#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zytherion_session::LlmMessage;

pub const OPENROUTER_MAX_TOKENS_CAP: u32 = 1500;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmCallConfig {
    pub provider_key: String,
    pub model_id: String,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub reasoning_effort: Option<String>,
    pub json_mode: bool,
}

impl LlmCallConfig {
    /// Enforce OpenRouter credit-reservation cap (`<= 1500` tokens when provider is `openrouter`).
    pub fn effective_max_tokens(&self) -> u32 {
        let requested = self.max_tokens.unwrap_or(1500).max(64);
        if self.provider_key == "openrouter" {
            requested.min(OPENROUTER_MAX_TOKENS_CAP)
        } else {
            requested
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateOptions {
    pub config: LlmCallConfig,
    pub messages: Vec<LlmMessage>,
    #[serde(default)]
    pub tools: Vec<ToolDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt_override: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum StreamChunk {
    TextDelta {
        text: String,
    },
    ReasoningDelta {
        text: String,
    },
    ToolCallStart {
        id: String,
        name: String,
    },
    ToolCallDelta {
        id: String,
        arguments_delta: String,
    },
    ToolCallEnd {
        id: String,
    },
    Usage {
        usage: TokenUsage,
    },
    Finished {
        finish_reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterCredentials {
    pub provider_key: String,
    pub api_key: String,
    pub base_url: Option<String>,
    pub organization_header: Option<String>,
    pub attribution_referer: Option<String>,
    pub attribution_title: Option<String>,
}
