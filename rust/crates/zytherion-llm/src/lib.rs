#![forbid(unsafe_code)]

//! DeepSeek Harness LLM runtime & Zytherion provider adapters (`@deepseek-ai/dsh-llm` parity).

pub mod adapters;
pub mod assembler;
pub mod catalog;
pub mod error;
pub mod runtime;
pub mod types;

pub use adapters::{AnthropicAdapter, ChunkStream, GeminiAdapter, LlmAdapter, MockAdapter, OpenAiCompatibleAdapter};
pub use assembler::BlockAssembler;
pub use catalog::{compute_estimated_cost, default_model_catalog, select_automatic_model, CatalogModel, ModelCapabilities, ModelPricing, RoutingHints};
pub use error::{LlmError, ProviderErrorCode, NON_ADMIN_FALLBACK_REASON, NON_ADMIN_UNAVAILABLE_MSG};
pub use runtime::{LlmRuntime, PreparedCall, TokenMeter};
pub use types::{AdapterCredentials, GenerateOptions, LlmCallConfig, StreamChunk, TokenUsage, ToolDefinition, OPENROUTER_MAX_TOKENS_CAP};
