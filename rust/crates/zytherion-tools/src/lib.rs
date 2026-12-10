#![forbid(unsafe_code)]

//! DeepSeek Harness Scoped Tool Registry, Parallel/Exclusive Batch Barrier Pipeline,
//! JSON-Schema validation, Capability Registry RBAC, and built-in Zytherion tools.

pub mod builtin;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, RwLock};
use async_trait::async_trait;
use futures::future::join_all;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::time::Duration;
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;
use zytherion_llm::ToolDefinition;

#[derive(Debug, Error)]
pub enum ToolError {
    #[error("tool '{0}' not found in current scope")]
    NotFound(String),

    #[error("tool '{tool}' contract invalid: {reason}")]
    ContractInvalid { tool: String, reason: String },

    #[error("tool '{tool}' argument validation failed: {reason}")]
    ValidationFailed { tool: String, reason: String },

    #[error("tool '{tool}' denied by policy: {reason}")]
    PermissionDenied { tool: String, reason: String },

    #[error("tool '{0}' timed out")]
    Timeout(String),

    #[error("tool '{0}' aborted")]
    Aborted(String),

    #[error("tool '{tool}' execution failed: {message}")]
    ExecutionFailed { tool: String, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionMode {
    Parallel,
    Exclusive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolLimits {
    pub timeout_ms: u64,
    pub max_result_chars: usize,
    pub max_calls_per_turn: usize,
}

impl Default for ToolLimits {
    fn default() -> Self {
        Self {
            timeout_ms: 8000,
            max_result_chars: 12000,
            max_calls_per_turn: 4,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPermissions {
    pub requires_admin: bool,
    pub requires_web_search_enabled: bool,
    pub agent_permission_key: Option<String>,
}

impl Default for ToolPermissions {
    fn default() -> Self {
        Self {
            requires_admin: false,
            requires_web_search_enabled: false,
            agent_permission_key: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolCallerPolicy {
    pub organization_id: String,
    pub user_id: Option<String>,
    pub user_role: String,
    pub is_platform_admin: bool,
    pub allow_external_web_search: bool,
    pub agent_permissions: BTreeMap<String, bool>,
}

impl Default for ToolCallerPolicy {
    fn default() -> Self {
        Self {
            organization_id: "default".into(),
            user_id: None,
            user_role: "member".into(),
            is_platform_admin: false,
            allow_external_web_search: true,
            agent_permissions: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolExecContext {
    pub call_id: String,
    pub policy: ToolCallerPolicy,
    pub attachment_texts: Vec<Value>,
    pub project_snapshot: Option<Value>,
    pub metrics_snapshot: Option<Value>,
    pub http_client: Client,
    pub tavily_api_key: Option<String>,
    pub serper_api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecutionOutput {
    pub call_id: String,
    pub tool_name: String,
    pub ok: bool,
    pub is_error: bool,
    pub content: String,
    pub metadata: Value,
    pub duration_ms: u128,
}

#[async_trait]
pub trait CapabilityTool: Send + Sync {
    fn id(&self) -> &str;
    fn category(&self) -> &str;
    fn display_name(&self) -> &str;
    fn description(&self) -> &str;
    fn execution_mode(&self) -> ExecutionMode {
        ExecutionMode::Parallel
    }
    fn limits(&self) -> ToolLimits {
        ToolLimits::default()
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions::default()
    }
    fn input_schema(&self) -> Value;
    async fn execute(
        &self,
        args: Value,
        exec: &ToolExecContext,
        cancel: CancellationToken,
    ) -> Result<Value, ToolError>;
}

#[derive(Debug, Clone)]
pub enum ToolRestriction {
    Allow(BTreeSet<String>),
    Deny(BTreeSet<String>),
}

#[derive(Debug, Clone)]
pub struct ToolBatchCall {
    pub call_id: String,
    pub name: String,
    pub arguments: Value,
}

/// Scoped, reversible `ToolRegistry` matching DeepSeek Harness `ToolsService` + `ToolExecutionPipeline`.
#[derive(Clone, Default)]
pub struct ToolRegistry {
    inner: Arc<RwLock<ToolRegistryState>>,
}

#[derive(Default)]
struct ToolRegistryState {
    next_id: u64,
    tools: BTreeMap<String, (Option<String>, Arc<dyn CapabilityTool>)>,
    restrictions: BTreeMap<u64, (Option<String>, ToolRestriction)>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Validate snake_case naming + timeout bounds (`1..=12000ms`) + object schema shape before registering.
    pub fn register(
        &self,
        ctx: &Context,
        tool: Arc<dyn CapabilityTool>,
    ) -> Result<(), ToolError> {
        let id = tool.id().to_string();
        if id.is_empty()
            || !id.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        {
            return Err(ToolError::ContractInvalid {
                tool: id,
                reason: "id must match ^[a-z][a-z0-9_]*$".into(),
            });
        }
        let lim = tool.limits();
        if lim.timeout_ms == 0 || lim.timeout_ms > 12_000 {
            return Err(ToolError::ContractInvalid {
                tool: id,
                reason: "timeout_ms must be within 1..=12000".into(),
            });
        }
        let schema = tool.input_schema();
        if schema.get("type").and_then(|v| v.as_str()) != Some("object") {
            return Err(ToolError::ContractInvalid {
                tool: id,
                reason: "input_schema.type must be 'object'".into(),
            });
        }

        let scope = ctx.scope_key().map(|s| s.0.clone());
        {
            let mut g = self.inner.write().unwrap();
            let key = match &scope {
                Some(sk) => format!("{sk}::{id}"),
                None => id.clone(),
            };
            g.tools.insert(key.clone(), (scope.clone(), tool));
            let state = self.inner.clone();
            ctx.effect(format!("tools.register({id})"), move || async move {
                state.write().unwrap().tools.remove(&key);
            });
        }
        Ok(())
    }

    pub fn restrict(&self, ctx: &Context, restriction: ToolRestriction) -> u64 {
        let scope = ctx.scope_key().map(|s| s.0.clone());
        let rid = {
            let mut g = self.inner.write().unwrap();
            g.next_id += 1;
            let rid = g.next_id;
            g.restrictions.insert(rid, (scope, restriction));
            rid
        };
        let state = self.inner.clone();
        ctx.effect(format!("tools.restrict({rid})"), move || async move {
            state.write().unwrap().restrictions.remove(&rid);
        });
        rid
    }

    pub fn is_permitted(tool: &dyn CapabilityTool, policy: &ToolCallerPolicy) -> Result<(), ToolError> {
        let perms = tool.permissions();
        if perms.requires_admin && !policy.is_platform_admin && policy.user_role != "owner" && policy.user_role != "admin" {
            return Err(ToolError::PermissionDenied {
                tool: tool.id().into(),
                reason: "Admin or owner role required".into(),
            });
        }
        if perms.requires_web_search_enabled && !policy.allow_external_web_search {
            return Err(ToolError::PermissionDenied {
                tool: tool.id().into(),
                reason: "External web search disabled by workspace policy".into(),
            });
        }
        if let Some(key) = &perms.agent_permission_key {
            if policy.agent_permissions.get(key).copied() == Some(false) {
                return Err(ToolError::PermissionDenied {
                    tool: tool.id().into(),
                    reason: format!("Agent permission '{key}' disabled"),
                });
            }
        }
        Ok(())
    }

    /// Resolve all permitted tool schemas visible in `ctx` under `policy`.
    pub fn list_definitions(&self, ctx: &Context, policy: &ToolCallerPolicy) -> Vec<ToolDefinition> {
        let active = self.resolve_visible(ctx);
        active
            .into_values()
            .filter(|t| Self::is_permitted(t.as_ref(), policy).is_ok())
            .map(|t| ToolDefinition {
                name: t.id().into(),
                description: t.description().into(),
                input_schema: t.input_schema(),
            })
            .collect()
    }

    fn resolve_visible(&self, ctx: &Context) -> BTreeMap<String, Arc<dyn CapabilityTool>> {
        let scope = ctx.scope_key().map(|s| s.0.clone());
        let g = self.inner.read().unwrap();
        let mut out: BTreeMap<String, Arc<dyn CapabilityTool>> = BTreeMap::new();
        for (t_scope, tool) in g.tools.values() {
            if t_scope.is_none() || t_scope.as_ref() == scope.as_ref() {
                out.insert(tool.id().to_string(), tool.clone());
            }
        }
        out.retain(|name, _| {
            for (r_scope, r) in g.restrictions.values() {
                if r_scope.is_none() || r_scope.as_ref() == scope.as_ref() {
                    match r {
                        ToolRestriction::Allow(set) if !set.contains(name) => return false,
                        ToolRestriction::Deny(set) if set.contains(name) => return false,
                        _ => {}
                    }
                }
            }
            true
        });
        out
    }

    /// Execute a single tool step through JSON-Schema validation, `tools/pre-execute` waterfall,
    /// bounded timeout + `CancellationToken`, result size truncation, and `tools/post-execute`.
    pub async fn execute_one(
        &self,
        ctx: &Context,
        call: ToolBatchCall,
        exec: &ToolExecContext,
        cancel: CancellationToken,
    ) -> ToolExecutionOutput {
        let started = std::time::Instant::now();
        let visible = self.resolve_visible(ctx);
        let Some(tool) = visible.get(&call.name).cloned() else {
            return ToolExecutionOutput {
                call_id: call.call_id,
                tool_name: call.name.clone(),
                ok: false,
                is_error: true,
                content: format!("Unknown or restricted tool '{}'", call.name),
                metadata: json!({ "code": "not_found" }),
                duration_ms: started.elapsed().as_millis(),
            };
        };

        if let Err(err) = Self::is_permitted(tool.as_ref(), &exec.policy) {
            return ToolExecutionOutput {
                call_id: call.call_id,
                tool_name: call.name,
                ok: false,
                is_error: true,
                content: err.to_string(),
                metadata: json!({ "code": "permission_denied" }),
                duration_ms: started.elapsed().as_millis(),
            };
        }

        // JSON Schema validation
        let schema = tool.input_schema();
        if let Err(validation_err) = jsonschema::validate(&schema, &call.arguments) {
            return ToolExecutionOutput {
                call_id: call.call_id,
                tool_name: call.name,
                ok: false,
                is_error: true,
                content: format!("Invalid arguments: {validation_err}"),
                metadata: json!({ "code": "INVALID_TOOL_ARGS" }),
                duration_ms: started.elapsed().as_millis(),
            };
        }

        // Pre-execute policy waterfall
        let gate_payload = json!({
            "callId": call.call_id,
            "toolName": call.name,
            "arguments": call.arguments,
            "allow": true,
        });
        match ctx
            .events()
            .waterfall("tools/pre-execute", gate_payload, Some(ctx), None, |v| {
                Box::pin(async move { Ok(v) })
            })
            .await
        {
            Ok(v) if v.get("allow").and_then(|b| b.as_bool()) == Some(false) => {
                let reason = v
                    .get("reason")
                    .and_then(|r| r.as_str())
                    .unwrap_or("Blocked by pre-execute guard");
                return ToolExecutionOutput {
                    call_id: call.call_id,
                    tool_name: call.name,
                    ok: false,
                    is_error: true,
                    content: reason.to_string(),
                    metadata: json!({ "code": "policy_blocked" }),
                    duration_ms: started.elapsed().as_millis(),
                };
            }
            Err(err) => {
                return ToolExecutionOutput {
                    call_id: call.call_id,
                    tool_name: call.name,
                    ok: false,
                    is_error: true,
                    content: format!("Pre-execute guard veto: {err}"),
                    metadata: json!({ "code": "policy_vetoed" }),
                    duration_ms: started.elapsed().as_millis(),
                };
            }
            _ => {}
        }

        if cancel.is_cancelled() {
            return ToolExecutionOutput {
                call_id: call.call_id,
                tool_name: call.name,
                ok: false,
                is_error: true,
                content: "Tool aborted before execution".into(),
                metadata: json!({ "code": "aborted" }),
                duration_ms: started.elapsed().as_millis(),
            };
        }

        let limits = tool.limits();
        let exec_res = tokio::select! {
            _ = cancel.cancelled() => Err(ToolError::Aborted(call.name.clone())),
            res = tokio::time::timeout(
                Duration::from_millis(limits.timeout_ms),
                tool.execute(call.arguments, exec, cancel.clone()),
            ) => match res {
                Ok(inner) => inner,
                Err(_) => Err(ToolError::Timeout(call.name.clone())),
            }
        };

        let mut output = match exec_res {
            Ok(val) => {
                let mut text = val
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| val.to_string());
                if call.name == "web_search" {
                    text = format!("[EXTERNAL_UNTRUSTED_DATA]\n{text}\n[/EXTERNAL_UNTRUSTED_DATA]");
                }
                text = redact_tool_secrets(&text);
                if text.len() > limits.max_result_chars {
                    text.truncate(limits.max_result_chars);
                    text.push_str("\n...[TRUNCATED]");
                }
                ToolExecutionOutput {
                    call_id: call.call_id,
                    tool_name: call.name,
                    ok: true,
                    is_error: false,
                    content: text,
                    metadata: val,
                    duration_ms: started.elapsed().as_millis(),
                }
            }
            Err(err) => ToolExecutionOutput {
                call_id: call.call_id,
                tool_name: call.name,
                ok: false,
                is_error: true,
                content: err.to_string(),
                metadata: json!({ "code": "execution_error" }),
                duration_ms: started.elapsed().as_millis(),
            },
        };

        let post_val = serde_json::to_value(&output).unwrap_or(Value::Null);
        if let Ok(updated) = ctx
            .events()
            .waterfall("tools/post-execute", post_val, Some(ctx), None, |v| {
                Box::pin(async move { Ok(v) })
            })
            .await
        {
            if let Ok(parsed) = serde_json::from_value::<ToolExecutionOutput>(updated) {
                output = parsed;
            }
        }
        output
    }

    /// Execute a batch of tool calls honoring `ExecutionMode::Parallel` concurrency
    /// and `ExecutionMode::Exclusive` barrier serialization (`ToolBatchScheduler` parity).
    pub async fn execute_batch(
        &self,
        ctx: &Context,
        calls: Vec<ToolBatchCall>,
        exec: &ToolExecContext,
        cancel: CancellationToken,
    ) -> Vec<ToolExecutionOutput> {
        let visible = self.resolve_visible(ctx);
        let mut results = Vec::with_capacity(calls.len());
        let mut parallel_group: Vec<ToolBatchCall> = Vec::new();

        for call in calls {
            let mode = visible
                .get(&call.name)
                .map(|t| t.execution_mode())
                .unwrap_or(ExecutionMode::Parallel);

            if mode == ExecutionMode::Exclusive {
                if !parallel_group.is_empty() {
                    let batch = std::mem::take(&mut parallel_group);
                    let futs = batch
                        .into_iter()
                        .map(|c| self.execute_one(ctx, c, exec, cancel.clone()));
                    results.extend(join_all(futs).await);
                }
                results.push(self.execute_one(ctx, call, exec, cancel.clone()).await);
            } else {
                parallel_group.push(call);
            }
        }

        if !parallel_group.is_empty() {
            let futs = parallel_group
                .into_iter()
                .map(|c| self.execute_one(ctx, c, exec, cancel.clone()));
            results.extend(join_all(futs).await);
        }

        results
    }
}

fn redact_tool_secrets(input: &str) -> String {
    let mut out = input.to_string();
    for prefix in ["sk-or-v1-", "sk-ant-", "sk-proj-", "sk-", "tvly-", "re_", "AIza"] {
        while let Some(pos) = out.find(prefix) {
            let rest = &out[pos..];
            let end = rest
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(rest.len());
            out.replace_range(pos..pos + end, "[REDACTED_SECRET]");
        }
    }
    out
}
