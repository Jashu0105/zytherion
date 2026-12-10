#![forbid(unsafe_code)]

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::{Stream, StreamExt};
use reqwest::Client;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use zytherion_session::{MessageBlock, MessageRole};

use crate::error::{LlmError, ProviderErrorCode};
use crate::types::{AdapterCredentials, GenerateOptions, StreamChunk, TokenUsage};

pub type ChunkStream = Pin<Box<dyn Stream<Item = Result<StreamChunk, LlmError>> + Send>>;

#[async_trait]
pub trait LlmAdapter: Send + Sync {
    fn provider_id(&self) -> &str;
    async fn stream(
        &self,
        creds: &AdapterCredentials,
        options: &GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError>;
}

fn map_http_status_error(provider: &str, status: u16, body: &str) -> LlmError {
    let lower = body.to_lowercase();
    let code = if status == 401 || status == 403 {
        ProviderErrorCode::AuthenticationFailed
    } else if status == 402 || lower.contains("insufficient_credits") || lower.contains("can only afford") {
        ProviderErrorCode::InsufficientCredits
    } else if status == 429 {
        ProviderErrorCode::RateLimited
    } else if status == 404 && lower.contains("model") {
        ProviderErrorCode::ModelUnavailable
    } else if status >= 500 {
        ProviderErrorCode::UpstreamError
    } else {
        ProviderErrorCode::InvalidRequest
    };

    LlmError::new(
        provider,
        code,
        format!("Provider '{provider}' returned HTTP {status}: {body}"),
    )
    .with_status(status)
}

fn flatten_text_blocks(blocks: &[MessageBlock]) -> String {
    blocks
        .iter()
        .filter_map(|b| match b {
            MessageBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Real HTTP/SSE OpenAI-compatible adapter supporting OpenRouter, OpenAI, and Compatible endpoints.
pub struct OpenAiCompatibleAdapter {
    provider_id: String,
    default_base_url: String,
    client: Client,
}

fn no_redirect_client() -> Client {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new())
}

impl OpenAiCompatibleAdapter {
    pub fn openrouter() -> Self {
        Self {
            provider_id: "openrouter".into(),
            default_base_url: "https://openrouter.ai/api/v1".into(),
            client: no_redirect_client(),
        }
    }

    pub fn openai() -> Self {
        Self {
            provider_id: "openai".into(),
            default_base_url: "https://api.openai.com/v1".into(),
            client: no_redirect_client(),
        }
    }

    pub fn compatible(base_url: impl Into<String>) -> Self {
        Self {
            provider_id: "compatible".into(),
            default_base_url: base_url.into(),
            client: no_redirect_client(),
        }
    }
}

#[async_trait]
impl LlmAdapter for OpenAiCompatibleAdapter {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    async fn stream(
        &self,
        creds: &AdapterCredentials,
        options: &GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError> {
        if creds.api_key.trim().is_empty() && self.provider_id != "compatible" {
            return Err(LlmError::new(
                &self.provider_id,
                ProviderErrorCode::MissingCredentials,
                format!("Missing API key for provider '{}'", self.provider_id),
            ));
        }

        let base = creds
            .base_url
            .as_deref()
            .unwrap_or(&self.default_base_url)
            .trim_end_matches('/');
        let url = format!("{base}/chat/completions");

        let mut wire_msgs: Vec<Value> = Vec::new();
        if let Some(sys) = &options.system_prompt_override {
            wire_msgs.push(json!({ "role": "system", "content": sys }));
        }
        for m in &options.messages {
            let role = match m.role {
                MessageRole::System => "system",
                MessageRole::Developer => "system",
                MessageRole::User => "user",
                MessageRole::Assistant => "assistant",
                MessageRole::Tool => "tool",
            };
            if m.role == MessageRole::Tool {
                wire_msgs.push(json!({
                    "role": "tool",
                    "tool_call_id": m.tool_call_id,
                    "content": flatten_text_blocks(&m.content),
                }));
            } else {
                let tool_calls: Vec<Value> = m
                    .content
                    .iter()
                    .filter_map(|b| match b {
                        MessageBlock::ToolCall { id, name, arguments } if !name.trim().is_empty() => Some(json!({
                            "id": id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": arguments.to_string(),
                            }
                        })),
                        _ => None,
                    })
                    .collect();
                let txt = flatten_text_blocks(&m.content);
                if tool_calls.is_empty() {
                    wire_msgs.push(json!({ "role": role, "content": txt }));
                } else {
                    wire_msgs.push(json!({
                        "role": role,
                        "content": if txt.is_empty() { Value::Null } else { Value::String(txt) },
                        "tool_calls": tool_calls,
                    }));
                }
            }
        }

        let mut body = json!({
            "model": options.config.model_id,
            "messages": wire_msgs,
            "stream": true,
            "max_tokens": options.config.effective_max_tokens(),
        });
        if let Some(temp) = options.config.temperature {
            body["temperature"] = json!(temp);
        }
        if !options.tools.is_empty() {
            body["tools"] = Value::Array(
                options
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "type": "function",
                            "function": {
                                "name": t.name,
                                "description": t.description,
                                "parameters": t.input_schema,
                            }
                        })
                    })
                    .collect(),
            );
        }

        let mut req = self.client.post(&url).json(&body);
        if !creds.api_key.trim().is_empty() {
            req = req.bearer_auth(&creds.api_key);
        }
        if self.provider_id == "openrouter" {
            req = req
                .header(
                    "HTTP-Referer",
                    creds.attribution_referer.as_deref().unwrap_or("https://zytherion.ai"),
                )
                .header(
                    "X-Title",
                    creds.attribution_title.as_deref().unwrap_or("Zytherion AI"),
                );
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(LlmError::new(&self.provider_id, ProviderErrorCode::Cancelled, "Request aborted"));
            }
            r = req.send() => {
                r.map_err(|e| LlmError::new(&self.provider_id, ProviderErrorCode::NetworkUnreachable, e.to_string()))?
            }
        };

        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(map_http_status_error(&self.provider_id, status, &txt));
        }

        let prov = self.provider_id.clone();
        let tc_ids = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::<u64, String>::new()));
        let sse = resp.bytes_stream().eventsource();
        let out_stream = sse
            .take_while(move |_| futures::future::ready(!cancel.is_cancelled()))
            .flat_map(move |ev_res| {
                let prov_inner = prov.clone();
                let tc_ids_inner = tc_ids.clone();
                let mut chunks: Vec<Result<StreamChunk, LlmError>> = Vec::new();
                match ev_res {
                    Err(e) => chunks.push(Err(LlmError::new(
                        &prov_inner,
                        ProviderErrorCode::UpstreamError,
                        e.to_string(),
                    ))),
                    Ok(ev) => {
                        if ev.data.trim() == "[DONE]" {
                            return futures::stream::iter(chunks);
                        }
                        if let Ok(parsed) = serde_json::from_str::<Value>(&ev.data) {
                            if let Some(usage) = parsed.get("usage").and_then(|u| u.as_object()) {
                                chunks.push(Ok(StreamChunk::Usage {
                                    usage: TokenUsage {
                                        prompt_tokens: usage.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                                        completion_tokens: usage.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                                        total_tokens: usage.get("total_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                                        reasoning_tokens: None,
                                        cached_tokens: None,
                                    },
                                }));
                            }
                            if let Some(choice) = parsed.get("choices").and_then(|c| c.get(0)) {
                                if let Some(delta) = choice.get("delta") {
                                    if let Some(txt) = delta.get("content").and_then(|v| v.as_str()) {
                                        if !txt.is_empty() {
                                            chunks.push(Ok(StreamChunk::TextDelta { text: txt.into() }));
                                        }
                                    }
                                    if let Some(reason) = delta.get("reasoning_content").or_else(|| delta.get("reasoning")).and_then(|v| v.as_str()) {
                                        if !reason.is_empty() {
                                            chunks.push(Ok(StreamChunk::ReasoningDelta { text: reason.into() }));
                                        }
                                    }
                                    if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                                        let mut id_map = tc_ids_inner.lock().unwrap();
                                        for tc in tcs {
                                            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                                            let explicit_id = tc.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty());
                                            let id = if let Some(eid) = explicit_id {
                                                id_map.insert(idx, eid.to_string());
                                                eid.to_string()
                                            } else {
                                                id_map
                                                    .entry(idx)
                                                    .or_insert_with(|| format!("tc_{idx}"))
                                                    .clone()
                                            };
                                            if let Some(fn_obj) = tc.get("function") {
                                                if let Some(name) = fn_obj.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                                                    chunks.push(Ok(StreamChunk::ToolCallStart { id: id.clone(), name: name.into() }));
                                                }
                                                if let Some(args) = fn_obj.get("arguments").and_then(|v| v.as_str()) {
                                                    if !args.is_empty() {
                                                        chunks.push(Ok(StreamChunk::ToolCallDelta { id, arguments_delta: args.into() }));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                                    chunks.push(Ok(StreamChunk::Finished { finish_reason: fr.into() }));
                                }
                            }
                        }
                    }
                }
                futures::stream::iter(chunks)
            });

        Ok(Box::pin(out_stream))
    }
}

/// Native Anthropic Messages API adapter (`/v1/messages` with `tool_use` & `tool_result`).
pub struct AnthropicAdapter {
    client: Client,
}

impl AnthropicAdapter {
    pub fn new() -> Self {
        Self { client: no_redirect_client() }
    }
}

impl Default for AnthropicAdapter {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl LlmAdapter for AnthropicAdapter {
    fn provider_id(&self) -> &str {
        "anthropic"
    }

    async fn stream(
        &self,
        creds: &AdapterCredentials,
        options: &GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError> {
        if creds.api_key.trim().is_empty() {
            return Err(LlmError::new("anthropic", ProviderErrorCode::MissingCredentials, "Missing Anthropic API key"));
        }
        let base = creds.base_url.as_deref().unwrap_or("https://api.anthropic.com/v1").trim_end_matches('/');
        let url = format!("{base}/messages");

        let mut system_parts = Vec::new();
        if let Some(s) = &options.system_prompt_override {
            system_parts.push(s.clone());
        }
        let mut ant_msgs = Vec::new();
        for m in &options.messages {
            match m.role {
                MessageRole::System | MessageRole::Developer => {
                    system_parts.push(flatten_text_blocks(&m.content));
                }
                MessageRole::User => {
                    ant_msgs.push(json!({ "role": "user", "content": flatten_text_blocks(&m.content) }));
                }
                MessageRole::Assistant => {
                    let blocks: Vec<Value> = m.content.iter().filter_map(|b| match b {
                        MessageBlock::Text { text } => Some(json!({ "type": "text", "text": text })),
                        MessageBlock::ToolCall { id, name, arguments } => Some(json!({
                            "type": "tool_use", "id": id, "name": name, "input": arguments
                        })),
                        _ => None,
                    }).collect();
                    ant_msgs.push(json!({ "role": "assistant", "content": blocks }));
                }
                MessageRole::Tool => {
                    ant_msgs.push(json!({
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": m.tool_call_id,
                            "content": flatten_text_blocks(&m.content),
                            "is_error": m.is_error.unwrap_or(false),
                        }]
                    }));
                }
            }
        }

        let mut body = json!({
            "model": options.config.model_id,
            "max_tokens": options.config.effective_max_tokens(),
            "stream": true,
            "messages": ant_msgs,
        });
        if !system_parts.is_empty() {
            body["system"] = json!(system_parts.join("\n\n"));
        }
        if !options.tools.is_empty() {
            body["tools"] = Value::Array(
                options.tools.iter().map(|t| json!({
                    "name": t.name, "description": t.description, "input_schema": t.input_schema
                })).collect(),
            );
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(LlmError::new("anthropic", ProviderErrorCode::Cancelled, "Request aborted")),
            r = self.client.post(&url)
                .header("x-api-key", &creds.api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .send() => r.map_err(|e| LlmError::new("anthropic", ProviderErrorCode::NetworkUnreachable, e.to_string()))?,
        };
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(map_http_status_error("anthropic", status, &txt));
        }

        let sse = resp.bytes_stream().eventsource();
        let active_tool_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let out_stream = sse
            .take_while(move |_| futures::future::ready(!cancel.is_cancelled()))
            .flat_map(move |ev_res| {
                let mut chunks = Vec::new();
                if let Ok(ev) = ev_res {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&ev.data) {
                        match parsed.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                            "content_block_start" => {
                                if let Some(cb) = parsed.get("content_block") {
                                    if cb.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                        let id = cb.get("id").and_then(|v| v.as_str()).unwrap_or("tool").to_string();
                                        let name = cb.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                        *active_tool_id.lock().unwrap() = Some(id.clone());
                                        chunks.push(Ok(StreamChunk::ToolCallStart { id, name }));
                                    }
                                }
                            }
                            "content_block_delta" => {
                                if let Some(delta) = parsed.get("delta") {
                                    match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                                        "text_delta" => {
                                            if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                                chunks.push(Ok(StreamChunk::TextDelta { text: t.into() }));
                                            }
                                        }
                                        "thinking_delta" => {
                                            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                                                chunks.push(Ok(StreamChunk::ReasoningDelta { text: t.into() }));
                                            }
                                        }
                                        "input_json_delta" => {
                                            if let Some(part) = delta.get("partial_json").and_then(|v| v.as_str()) {
                                                if let Some(id) = active_tool_id.lock().unwrap().clone() {
                                                    chunks.push(Ok(StreamChunk::ToolCallDelta { id, arguments_delta: part.into() }));
                                                }
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            "message_stop" => {
                                chunks.push(Ok(StreamChunk::Finished { finish_reason: "stop".into() }));
                            }
                            _ => {}
                        }
                    }
                }
                futures::stream::iter(chunks)
            });

        Ok(Box::pin(out_stream))
    }
}

/// Google Gemini `generateContent` / `streamGenerateContent` native function-calling adapter.
pub struct GeminiAdapter {
    client: Client,
}

impl GeminiAdapter {
    pub fn new() -> Self {
        Self { client: no_redirect_client() }
    }
}

impl Default for GeminiAdapter {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl LlmAdapter for GeminiAdapter {
    fn provider_id(&self) -> &str {
        "gemini"
    }

    async fn stream(
        &self,
        creds: &AdapterCredentials,
        options: &GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError> {
        if creds.api_key.trim().is_empty() {
            return Err(LlmError::new("gemini", ProviderErrorCode::MissingCredentials, "Missing Gemini API key"));
        }
        let base = creds.base_url.as_deref().unwrap_or("https://generativelanguage.googleapis.com/v1beta").trim_end_matches('/');
        let url = format!("{base}/models/{}:generateContent", options.config.model_id);

        let contents: Vec<Value> = options
            .messages
            .iter()
            .filter(|m| !matches!(m.role, MessageRole::System | MessageRole::Developer))
            .map(|m| {
                let role = match m.role {
                    MessageRole::Assistant => "model",
                    _ => "user",
                };
                json!({ "role": role, "parts": [{ "text": flatten_text_blocks(&m.content) }] })
            })
            .collect();

        let mut body = json!({
            "contents": contents,
            "generationConfig": { "maxOutputTokens": options.config.effective_max_tokens() }
        });
        if !options.tools.is_empty() {
            body["tools"] = json!([{
                "functionDeclarations": options.tools.iter().map(|t| json!({
                    "name": t.name, "description": t.description, "parameters": t.input_schema
                })).collect::<Vec<_>>()
            }]);
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(LlmError::new("gemini", ProviderErrorCode::Cancelled, "Request aborted")),
            r = self.client.post(&url).header("x-goog-api-key", &creds.api_key).json(&body).send() => r.map_err(|e| LlmError::new("gemini", ProviderErrorCode::NetworkUnreachable, e.to_string()))?,
        };
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(map_http_status_error("gemini", status, &txt));
        }

        let payload: Value = resp
            .json()
            .await
            .map_err(|e| LlmError::new("gemini", ProviderErrorCode::ProviderProtocol, e.to_string()))?;

        let mut chunks: Vec<Result<StreamChunk, LlmError>> = Vec::new();
        if let Some(parts) = payload
            .get("candidates")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"))
            .and_then(|p| p.as_array())
        {
            for (idx, part) in parts.iter().enumerate() {
                if let Some(txt) = part.get("text").and_then(|v| v.as_str()) {
                    chunks.push(Ok(StreamChunk::TextDelta { text: txt.into() }));
                }
                if let Some(fc) = part.get("functionCall") {
                    let id = format!("gem_call_{idx}");
                    let name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                    chunks.push(Ok(StreamChunk::ToolCallStart { id: id.clone(), name }));
                    chunks.push(Ok(StreamChunk::ToolCallDelta { id, arguments_delta: args.to_string() }));
                }
            }
        }
        chunks.push(Ok(StreamChunk::Finished { finish_reason: "stop".into() }));
        Ok(Box::pin(futures::stream::iter(chunks)))
    }
}

/// Deterministic offline adapter for E2E & agent-eval testing.
pub struct MockAdapter {
    provider_id: String,
    scripted: Arc<Mutex<Vec<Result<Vec<StreamChunk>, LlmError>>>>,
}

impl MockAdapter {
    pub fn new(provider_id: impl Into<String>, responses: Vec<Result<Vec<StreamChunk>, LlmError>>) -> Self {
        Self {
            provider_id: provider_id.into(),
            scripted: Arc::new(Mutex::new(responses)),
        }
    }
}

#[async_trait]
impl LlmAdapter for MockAdapter {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    async fn stream(
        &self,
        _creds: &AdapterCredentials,
        _options: &GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError> {
        if cancel.is_cancelled() {
            return Err(LlmError::new(&self.provider_id, ProviderErrorCode::Cancelled, "Cancelled"));
        }
        let next = {
            let mut g = self.scripted.lock().unwrap();
            if g.is_empty() {
                Ok(vec![
                    StreamChunk::TextDelta { text: "Mock response".into() },
                    StreamChunk::Finished { finish_reason: "stop".into() },
                ])
            } else {
                g.remove(0)
            }
        };
        let chunks = next?;
        Ok(Box::pin(futures::stream::iter(chunks.into_iter().map(Ok))))
    }
}
