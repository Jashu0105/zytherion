#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, RwLock,
};
use futures::StreamExt;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;

use crate::adapters::{
    AnthropicAdapter, ChunkStream, GeminiAdapter, LlmAdapter, OpenAiCompatibleAdapter,
};
use crate::error::{LlmError, ProviderErrorCode};
use crate::types::{AdapterCredentials, GenerateOptions, LlmCallConfig, StreamChunk, TokenUsage};

/// Immutable prepared adapter dispatch matching `@deepseek-ai/dsh-llm` `PreparedCall`.
pub struct PreparedCall {
    pub config: LlmCallConfig,
    adapter: Arc<dyn LlmAdapter>,
    creds: AdapterCredentials,
    ctx: Context,
    consumed: AtomicBool,
}

impl PreparedCall {
    pub async fn stream(
        &self,
        options: GenerateOptions,
        cancel: CancellationToken,
    ) -> Result<ChunkStream, LlmError> {
        if self.consumed.swap(true, Ordering::SeqCst) {
            return Err(LlmError::new(
                &self.config.provider_key,
                ProviderErrorCode::InvalidPreparedCall,
                "PreparedCall already consumed",
            ));
        }
        if options.config.provider_key != self.config.provider_key
            || options.config.model_id != self.config.model_id
        {
            return Err(LlmError::new(
                &self.config.provider_key,
                ProviderErrorCode::InvalidPreparedCall,
                "GenerateOptions config does not match PreparedCall",
            ));
        }

        // Notify `llm/stream` Cordis waterfall observers/transformers before wire call
        let hook_payload = json!({
            "providerKey": options.config.provider_key,
            "modelId": options.config.model_id,
            "effectiveMaxTokens": options.config.effective_max_tokens(),
            "toolCount": options.tools.len(),
        });
        self.ctx
            .events()
            .waterfall("llm/stream", hook_payload, Some(&self.ctx), None, |v| {
                Box::pin(async move { Ok(v) })
            })
            .await
            .map_err(|e| {
                LlmError::new(
                    &options.config.provider_key,
                    ProviderErrorCode::InvalidRequest,
                    format!("llm/stream waterfall vetoed or failed: {e}"),
                )
            })?;

        self.adapter.stream(&self.creds, &options, cancel).await
    }
}

/// Cumulative session/workspace token meter.
#[derive(Debug, Default, Clone)]
pub struct TokenMeter {
    inner: Arc<RwLock<TokenUsage>>,
}

impl TokenMeter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(&self, usage: &TokenUsage) {
        let mut g = self.inner.write().unwrap();
        g.prompt_tokens += usage.prompt_tokens;
        g.completion_tokens += usage.completion_tokens;
        g.total_tokens += usage.total_tokens;
    }

    pub fn snapshot(&self) -> TokenUsage {
        self.inner.read().unwrap().clone()
    }
}

/// Central `ctx.llm` runtime coordinating adapters, credentials, retries, and fallbacks.
#[derive(Clone)]
pub struct LlmRuntime {
    ctx: Context,
    adapters: Arc<RwLock<HashMap<String, Arc<dyn LlmAdapter>>>>,
    credentials: Arc<RwLock<HashMap<String, AdapterCredentials>>>,
    pub meter: TokenMeter,
}

impl LlmRuntime {
    pub fn new(ctx: Context) -> Self {
        Self {
            ctx,
            adapters: Arc::new(RwLock::new(HashMap::new())),
            credentials: Arc::new(RwLock::new(HashMap::new())),
            meter: TokenMeter::new(),
        }
    }

    /// Register all built-in HTTP/SSE production adapters (OpenRouter, OpenAI, Anthropic, Gemini).
    pub fn register_default_adapters(&self) {
        self.register_adapter("openrouter", Arc::new(OpenAiCompatibleAdapter::openrouter()));
        self.register_adapter("openai", Arc::new(OpenAiCompatibleAdapter::openai()));
        self.register_adapter("anthropic", Arc::new(AnthropicAdapter::new()));
        self.register_adapter("gemini", Arc::new(GeminiAdapter::new()));
        self.register_adapter(
            "compatible",
            Arc::new(OpenAiCompatibleAdapter::compatible("http://localhost:11434/v1")),
        );
    }

    pub fn register_adapter(&self, provider_key: impl Into<String>, adapter: Arc<dyn LlmAdapter>) {
        self.adapters
            .write()
            .unwrap()
            .insert(provider_key.into(), adapter);
    }

    pub fn set_credentials(&self, creds: AdapterCredentials) {
        self.credentials
            .write()
            .unwrap()
            .insert(creds.provider_key.clone(), creds);
    }

    pub fn clone_with_fresh_credentials(&self) -> Self {
        Self {
            ctx: self.ctx.clone(),
            adapters: self.adapters.clone(),
            credentials: Arc::new(RwLock::new(HashMap::new())),
            meter: self.meter.clone(),
        }
    }

    pub fn prepare_call_with_creds(
        &self,
        config: LlmCallConfig,
        per_request_creds: &HashMap<String, AdapterCredentials>,
    ) -> Result<PreparedCall, LlmError> {
        let adapter = self
            .adapters
            .read()
            .unwrap()
            .get(&config.provider_key)
            .cloned()
            .ok_or_else(|| {
                LlmError::new(
                    &config.provider_key,
                    ProviderErrorCode::ProviderDisabled,
                    format!("No adapter registered for provider '{}'", config.provider_key),
                )
            })?;

        let creds = per_request_creds
            .get(&config.provider_key)
            .cloned()
            .ok_or_else(|| {
                LlmError::new(
                    &config.provider_key,
                    ProviderErrorCode::MissingCredentials,
                    format!("Missing credentials for provider '{}'", config.provider_key),
                )
            })?;

        Ok(PreparedCall {
            config,
            adapter,
            creds,
            ctx: self.ctx.clone(),
            consumed: AtomicBool::new(false),
        })
    }

    pub fn prepare_call(&self, config: LlmCallConfig) -> Result<PreparedCall, LlmError> {
        let creds_guard = self.credentials.read().unwrap();
        self.prepare_call_with_creds(config, &creds_guard)
    }

    /// Execute `primary` + optional `fallbacks` with bounded retries and role-safe error masking,
    /// using caller-supplied per-request credentials without mutating shared runtime state.
    pub async fn generate_with_fallback_with_creds(
        &self,
        candidates: Vec<LlmCallConfig>,
        per_request_creds: &HashMap<String, AdapterCredentials>,
        options: GenerateOptions,
        cancel: CancellationToken,
        is_platform_admin: bool,
    ) -> Result<(Vec<StreamChunk>, LlmCallConfig, Option<Value>), LlmError> {
        self.generate_with_fallback_inner(
            candidates,
            Some(per_request_creds),
            options,
            cancel,
            is_platform_admin,
        )
        .await
    }

    /// Execute `primary` + optional `fallbacks` with bounded retries and role-safe error masking.
    pub async fn generate_with_fallback(
        &self,
        candidates: Vec<LlmCallConfig>,
        options: GenerateOptions,
        cancel: CancellationToken,
        is_platform_admin: bool,
    ) -> Result<(Vec<StreamChunk>, LlmCallConfig, Option<Value>), LlmError> {
        self.generate_with_fallback_inner(candidates, None, options, cancel, is_platform_admin)
            .await
    }

    async fn generate_with_fallback_inner(
        &self,
        candidates: Vec<LlmCallConfig>,
        per_request_creds: Option<&HashMap<String, AdapterCredentials>>,
        options: GenerateOptions,
        cancel: CancellationToken,
        is_platform_admin: bool,
    ) -> Result<(Vec<StreamChunk>, LlmCallConfig, Option<Value>), LlmError> {
        let mut last_err: Option<LlmError> = None;
        let primary_cfg = candidates.first().cloned();

        for (idx, cfg) in candidates.into_iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(LlmError::new(
                    &cfg.provider_key,
                    ProviderErrorCode::Cancelled,
                    "Aborted",
                ));
            }
            let call = match per_request_creds {
                Some(creds) => self.prepare_call_with_creds(cfg.clone(), creds),
                None => self.prepare_call(cfg.clone()),
            };
            let call = match call {
                Ok(c) => c,
                Err(e) => {
                    last_err = Some(e);
                    continue;
                }
            };
            let mut req_opts = options.clone();
            req_opts.config = cfg.clone();

            match call.stream(req_opts, cancel.clone()).await {
                Ok(mut stream) => {
                    let mut out = Vec::new();
                    let mut stream_err = None;
                    while let Some(item) = stream.next().await {
                        match item {
                            Ok(StreamChunk::Usage { usage }) => {
                                self.meter.record(&usage);
                                out.push(StreamChunk::Usage { usage });
                            }
                            Ok(ch) => out.push(ch),
                            Err(e) => {
                                stream_err = Some(e);
                                break;
                            }
                        }
                    }
                    if let Some(e) = stream_err {
                        last_err = Some(e);
                        continue;
                    }

                    let fallback_banner = if idx > 0 {
                        let req_id = primary_cfg.as_ref().map(|p| p.model_id.clone()).unwrap_or_default();
                        Some(json!({
                            "active": true,
                            "requestedModel": req_id,
                            "usedModel": cfg.model_id,
                            "usedProvider": cfg.provider_key,
                            "reason": if is_platform_admin {
                                last_err.as_ref().map(|e| e.public_message.clone()).unwrap_or_default()
                            } else {
                                crate::error::NON_ADMIN_FALLBACK_REASON.to_string()
                            }
                        }))
                    } else {
                        None
                    };
                    return Ok((out, cfg, fallback_banner));
                }
                Err(e) => {
                    last_err = Some(e);
                }
            }
        }

        let err = last_err.unwrap_or_else(|| {
            LlmError::new(
                "openrouter",
                ProviderErrorCode::ModelUnavailable,
                "No candidate model available",
            )
        });
        Err(err.apply_role_safe(is_platform_admin))
    }
}
