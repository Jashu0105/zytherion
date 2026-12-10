#![forbid(unsafe_code)]

use std::sync::Arc;
use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;

use crate::{
    CapabilityTool, ExecutionMode, ToolError, ToolExecContext, ToolLimits, ToolPermissions,
    ToolRegistry,
};

pub struct WebSearchTool;
#[async_trait]
impl CapabilityTool for WebSearchTool {
    fn id(&self) -> &str {
        "web_search"
    }
    fn category(&self) -> &str {
        "research"
    }
    fn display_name(&self) -> &str {
        "Web Search"
    }
    fn description(&self) -> &str {
        "Search live public web sources (Tavily / Serper) for current information."
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions {
            requires_admin: false,
            requires_web_search_enabled: true,
            agent_permission_key: Some("webSearch".into()),
        }
    }
    fn limits(&self) -> ToolLimits {
        ToolLimits {
            timeout_ms: 10_000,
            max_result_chars: 10_000,
            max_calls_per_turn: 3,
        }
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": { "type": "string", "minLength": 2 }
            }
        })
    }
    async fn execute(
        &self,
        args: Value,
        exec: &ToolExecContext,
        cancel: CancellationToken,
    ) -> Result<Value, ToolError> {
        let query = args
            .get("query")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ToolError::ValidationFailed {
                tool: "web_search".into(),
                reason: "query missing".into(),
            })?;

        if let Some(key) = exec.tavily_api_key.as_deref().filter(|k| !k.is_empty()) {
            let req = exec.http_client.post("https://api.tavily.com/search").json(&json!({
                "api_key": key,
                "query": query,
                "search_depth": "basic",
                "max_results": 4
            }));
            let res = tokio::select! {
                _ = cancel.cancelled() => return Err(ToolError::Aborted("web_search".into())),
                r = req.send() => r.map_err(|e| ToolError::ExecutionFailed { tool: "web_search".into(), message: e.to_string() })?,
            };
            if res.status().is_success() {
                if let Ok(body) = res.json::<Value>().await {
                    let results = body.get("results").and_then(|r| r.as_array()).cloned().unwrap_or_default();
                    if !results.is_empty() {
                        let text = results
                            .iter()
                            .map(|r| {
                                format!(
                                    "Title: {}\nSource: {}\nContent: {}",
                                    r.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                                    r.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                                    r.get("content").and_then(|v| v.as_str()).unwrap_or("")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n\n");
                        return Ok(json!({ "ok": true, "engine": "tavily", "text": text }));
                    }
                }
            }
        }

        if let Some(key) = exec.serper_api_key.as_deref().filter(|k| !k.is_empty()) {
            let req = exec
                .http_client
                .post("https://google.serper.dev/search")
                .header("X-API-KEY", key)
                .json(&json!({ "q": query }));
            let res = tokio::select! {
                _ = cancel.cancelled() => return Err(ToolError::Aborted("web_search".into())),
                r = req.send() => r.map_err(|e| ToolError::ExecutionFailed { tool: "web_search".into(), message: e.to_string() })?,
            };
            if res.status().is_success() {
                if let Ok(body) = res.json::<Value>().await {
                    let organic = body.get("organic").and_then(|r| r.as_array()).cloned().unwrap_or_default();
                    if !organic.is_empty() {
                        let text = organic
                            .iter()
                            .take(4)
                            .map(|r| {
                                format!(
                                    "Title: {}\nSource: {}\nSnippet: {}",
                                    r.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                                    r.get("link").and_then(|v| v.as_str()).unwrap_or(""),
                                    r.get("snippet").and_then(|v| v.as_str()).unwrap_or("")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n\n");
                        return Ok(json!({ "ok": true, "engine": "serper", "text": text }));
                    }
                }
            }
        }

        Ok(json!({
            "ok": false,
            "engine": "none",
            "text": "Web search unavailable or no search keys configured."
        }))
    }
}

pub struct AttachmentReaderTool;
#[async_trait]
impl CapabilityTool for AttachmentReaderTool {
    fn id(&self) -> &str {
        "attachment_reader"
    }
    fn category(&self) -> &str {
        "context"
    }
    fn display_name(&self) -> &str {
        "Attachment Reader"
    }
    fn description(&self) -> &str {
        "Inspect parsed text content from user-uploaded attachments in this conversation."
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions {
            agent_permission_key: Some("attachmentReader".into()),
            ..Default::default()
        }
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": { "filename": { "type": "string" } } })
    }
    async fn execute(&self, args: Value, exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        let filter = args.get("filename").and_then(|v| v.as_str());
        let matched: Vec<&Value> = exec
            .attachment_texts
            .iter()
            .filter(|a| filter.is_none_or(|f| a.get("filename").and_then(|v| v.as_str()) == Some(f)))
            .collect();
        let text = if matched.is_empty() {
            "No matching uploaded attachments found in this turn.".to_string()
        } else {
            serde_json::to_string_pretty(&matched).unwrap_or_default()
        };
        Ok(json!({ "ok": true, "count": matched.len(), "text": text }))
    }
}

pub struct ProjectContextTool;
#[async_trait]
impl CapabilityTool for ProjectContextTool {
    fn id(&self) -> &str {
        "project_context"
    }
    fn category(&self) -> &str {
        "context"
    }
    fn display_name(&self) -> &str {
        "Project Context"
    }
    fn description(&self) -> &str {
        "Read project-level system instructions and shared knowledge notes."
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions {
            agent_permission_key: Some("projectContext".into()),
            ..Default::default()
        }
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {} })
    }
    async fn execute(&self, _args: Value, exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        match &exec.project_snapshot {
            Some(proj) => Ok(json!({ "ok": true, "project": proj, "text": proj.to_string() })),
            None => Ok(json!({ "ok": false, "text": "No project bound to this conversation." })),
        }
    }
}

pub struct WorkspaceMetricsTool;
#[async_trait]
impl CapabilityTool for WorkspaceMetricsTool {
    fn id(&self) -> &str {
        "workspace_metrics"
    }
    fn category(&self) -> &str {
        "analytics"
    }
    fn display_name(&self) -> &str {
        "Workspace Metrics"
    }
    fn description(&self) -> &str {
        "Summarize workspace usage metrics for admin/business analysis."
    }
    fn execution_mode(&self) -> ExecutionMode {
        ExecutionMode::Exclusive
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions {
            requires_admin: false,
            requires_web_search_enabled: false,
            agent_permission_key: Some("workspaceMetrics".into()),
        }
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {} })
    }
    async fn execute(&self, _args: Value, exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        let text = exec
            .metrics_snapshot
            .as_ref()
            .map(Value::to_string)
            .unwrap_or_else(|| "Workspace metrics snapshot unavailable.".into());
        Ok(json!({ "ok": exec.metrics_snapshot.is_some(), "text": text }))
    }
}

pub struct DelegateSpecialistTool;
#[async_trait]
impl CapabilityTool for DelegateSpecialistTool {
    fn id(&self) -> &str {
        "delegate_specialist"
    }
    fn category(&self) -> &str {
        "orchestration"
    }
    fn display_name(&self) -> &str {
        "Delegate to Specialist"
    }
    fn description(&self) -> &str {
        "Delegate a focused subtask to a specialized Zytherion persona (max depth 1)."
    }
    fn permissions(&self) -> ToolPermissions {
        ToolPermissions {
            requires_admin: false,
            requires_web_search_enabled: false,
            agent_permission_key: Some("specialistDelegation".into()),
        }
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["agentSlug", "task"],
            "properties": {
                "agentSlug": { "type": "string" },
                "task": { "type": "string" }
            }
        })
    }
    async fn execute(&self, args: Value, _exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        let slug = args.get("agentSlug").and_then(|v| v.as_str()).unwrap_or("zytherion-research");
        let task = args.get("task").and_then(|v| v.as_str()).unwrap_or("");
        Ok(json!({
            "ok": true,
            "delegatedTo": slug,
            "text": format!("Delegated specialist task to '{slug}': {task}")
        }))
    }
}

/// Register all core built-in Zytherion capabilities on `ToolRegistry` bound to `ctx`.
pub fn register_builtin_capabilities(registry: &ToolRegistry, ctx: &Context) -> Result<(), ToolError> {
    registry.register(ctx, Arc::new(WebSearchTool))?;
    registry.register(ctx, Arc::new(AttachmentReaderTool))?;
    registry.register(ctx, Arc::new(ProjectContextTool))?;
    registry.register(ctx, Arc::new(WorkspaceMetricsTool))?;
    registry.register(ctx, Arc::new(DelegateSpecialistTool))?;
    Ok(())
}
