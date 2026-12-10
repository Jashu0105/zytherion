#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::convert::Infallible;
use std::time::Instant;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
    Json,
};
use chrono::Utc;
use futures::stream::Stream;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;
use zytherion_agent::{default_zytherion_agents, AgentSpec, ReactLoopDriver};
use zytherion_db::QueryOptions;
use zytherion_llm::{
    compute_estimated_cost, default_model_catalog, select_automatic_model, AdapterCredentials,
    LlmCallConfig, RoutingHints,
};
use zytherion_prompt::SystemPromptService;
use zytherion_security::{decrypt_secret_with_migration, validate_outbound_url};
use zytherion_session::{Session, SessionEventInput, SessionHeader, SurfaceOp};
use zytherion_tools::{ToolCallerPolicy, ToolExecContext};

use crate::middleware::{
    api_err, extract_client_ip, require_not_viewer, resolve_auth_org, ApiError, AuthOrgContext,
};
use crate::state::AppState;

fn with_id_alias(mut doc: Value) -> Value {
    if let Some(obj) = doc.as_object_mut() {
        if let Some(id_val) = obj.get("_id").cloned() {
            obj.entry("id").or_insert(id_val);
        }
    }
    doc
}

async fn build_org_driver(state: &AppState, org_id: &str) -> (ReactLoopDriver, HashSet<String>) {
    let llm = state.llm.clone_with_fresh_credentials();
    let mut configured = HashSet::new();
    if let Some(key) = state.config.openrouter_api_key.as_deref().filter(|k| !k.is_empty()) {
        llm.set_credentials(AdapterCredentials {
            provider_key: "openrouter".into(),
            api_key: key.to_string(),
            base_url: None,
            organization_header: None,
            attribution_referer: Some(state.config.frontend_url.clone()),
            attribution_title: Some("Zytherion AI".into()),
        });
        configured.insert("openrouter".to_string());
    }
    if let Ok(providers) = state
        .db
        .backend
        .find(
            "AIProvider",
            json!({ "organizationId": org_id, "enabled": true }),
            QueryOptions::default(),
        )
        .await
    {
        for prov in providers {
            let Some(key_name) = prov["providerKey"].as_str() else { continue };
            let Some(enc) = prov["encryptedApiKey"].as_str() else { continue };
            if enc.is_empty() {
                continue;
            }
            let base_url = prov["baseUrl"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|u| validate_outbound_url(u).ok());
            if let Ok(dec) = decrypt_secret_with_migration(
                enc,
                &state.config.credential_encryption_key,
                &state.config.legacy_credential_keys,
            ) {
                llm.set_credentials(AdapterCredentials {
                    provider_key: key_name.into(),
                    api_key: dec.plaintext,
                    base_url,
                    organization_header: None,
                    attribution_referer: Some(state.config.frontend_url.clone()),
                    attribution_title: Some("Zytherion AI".into()),
                });
                configured.insert(key_name.to_string());
            }
        }
    }
    let driver = ReactLoopDriver::new(
        state.kernel.clone(),
        llm,
        SystemPromptService::new(),
        state.tools.clone(),
    );
    (driver, configured)
}

fn agent_spec_from_doc(doc: &Value) -> AgentSpec {
    let mut base = serde_json::from_value::<AgentSpec>(doc.clone()).unwrap_or_else(|_| {
        let mut b = default_zytherion_agents().into_iter().next().unwrap();
        if let Some(s) = doc["slug"].as_str() {
            b.slug = s.into();
        }
        b
    });
    if let Some(p) = doc["defaultProvider"]
        .as_str()
        .or_else(|| doc["modelConfig"]["providerKey"].as_str())
        .or_else(|| doc["providerKey"].as_str())
    {
        if !p.is_empty() {
            base.provider_key = p.to_string();
        }
    }
    if let Some(m) = doc["defaultModel"]
        .as_str()
        .or_else(|| doc["modelConfig"]["modelId"].as_str())
        .or_else(|| doc["modelId"].as_str())
    {
        if !m.is_empty() {
            base.model_id = m.to_string();
        }
    }
    if let Some(mh) = doc["maxHistoryMessages"]
        .as_u64()
        .or_else(|| doc["memoryConfig"]["maxHistoryMessages"].as_u64())
        .or_else(|| doc["contextSettings"]["maxHistoryMessages"].as_u64())
    {
        base.max_history_messages = mh as usize;
    }
    if let Some(temp) = doc["contextSettings"]["temperature"].as_f64() {
        base.temperature = temp as f32;
    }
    if let Some(mt) = doc["contextSettings"]["maxTokens"].as_u64() {
        base.max_tokens = mt as u32;
    }
    base
}

fn api_err_with_code(status: StatusCode, msg: impl Into<String>, code: &str, diag: Value) -> ApiError {
    (
        status,
        Json(json!({
            "message": msg.into(),
            "code": code,
            "diagnostics": diag
        })),
    )
}

async fn execute_prepared_turn(
    state: &AppState,
    ctx: &AuthOrgContext,
    body: &Value,
    tx_events: Option<mpsc::Sender<Result<Event, Infallible>>>,
    cancel: CancellationToken,
) -> Result<Value, ApiError> {
    let started = Instant::now();
    let regenerate = body["regenerate"].as_bool().unwrap_or(false);
    let raw_msg_input = body["message"].as_str().unwrap_or("").trim().to_string();
    if !regenerate && raw_msg_input.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Valid non-empty message is required."));
    }
    if raw_msg_input.len() > 12_000 {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "Message too long (max 12000 characters).",
        ));
    }

    let project_id_opt = body["projectId"].as_str().filter(|s| !s.is_empty());
    let mut project_snapshot: Option<Value> = None;
    if let Some(pid) = project_id_opt {
        let proj = state
            .db
            .backend
            .find_one("Project", json!({ "_id": pid, "organizationId": ctx.organization_id }))
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
            .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Project not found."))?;
        let is_owner = proj["ownerUserId"].as_str() == Some(ctx.user_id.as_str());
        let is_org_admin = matches!(ctx.membership_role.as_str(), "owner" | "admin");
        if proj["experienceMode"].as_str() == Some("personal") && !is_owner && !is_org_admin {
            return Err(api_err(StatusCode::FORBIDDEN, "Access denied to requested project."));
        }
        project_snapshot = Some(proj);
    }

    let conv = if let Some(cid) = body["conversationId"].as_str().filter(|s| !s.is_empty()) {
        state
            .db
            .backend
            .find_one(
                "Conversation",
                json!({ "_id": cid, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
            )
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
            .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Conversation not found."))?
    } else {
        let title = if raw_msg_input.len() > 48 {
            format!("{}...", &raw_msg_input[..45])
        } else {
            raw_msg_input.clone()
        };
        state
            .db
            .backend
            .create(
                "Conversation",
                json!({
                    "organizationId": ctx.organization_id,
                    "userId": ctx.user_id,
                    "title": title,
                    "experienceMode": body["experienceMode"].as_str().unwrap_or("personal"),
                    "projectId": body["projectId"],
                    "selectedProviderKey": body["providerKey"],
                    "selectedModelId": body["modelId"],
                    "modelSelectionMode": body["modelSelectionMode"].as_str().unwrap_or("auto"),
                    "contextSettings": {},
                    "pinned": false,
                    "archived": false,
                    "messageCount": 0,
                    "lastMessageAt": Utc::now().to_rfc3339()
                }),
            )
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
    };

    let conv_id = conv["_id"].as_str().unwrap_or_default().to_string();

    if project_snapshot.is_none() {
        if let Some(conv_pid) = conv["projectId"].as_str().filter(|s| !s.is_empty()) {
            project_snapshot = state
                .db
                .backend
                .find_one("Project", json!({ "_id": conv_pid, "organizationId": ctx.organization_id }))
                .await
                .ok()
                .flatten();
        }
    }

    // Load prior persisted messages for history & regenerate support
    let prior_msgs = state
        .db
        .backend
        .find(
            "Message",
            json!({ "conversationId": conv_id, "organizationId": ctx.organization_id }),
            QueryOptions { sort: Some(("createdAt".into(), 1)), limit: None },
        )
        .await
        .unwrap_or_default();

    let (raw_msg, user_msg_doc, history_msgs) = if regenerate {
        // Drop any trailing assistant messages and reuse the last user message
        let mut kept = prior_msgs;
        while kept.last().is_some_and(|m| m["role"].as_str() == Some("assistant")) {
            if let Some(removed) = kept.pop() {
                if let Some(rid) = removed["_id"].as_str() {
                    let _ = state
                        .db
                        .backend
                        .delete_one("Message", json!({ "_id": rid, "organizationId": ctx.organization_id }))
                        .await;
                }
            }
        }
        let last_user = kept
            .pop()
            .ok_or_else(|| api_err(StatusCode::BAD_REQUEST, "No user message found to regenerate."))?;
        let text = last_user["content"].as_str().unwrap_or("").trim().to_string();
        (text, last_user, kept)
    } else {
        let udoc = state
            .db
            .backend
            .create(
                "Message",
                json!({
                    "organizationId": ctx.organization_id,
                    "conversationId": conv_id,
                    "userId": ctx.user_id,
                    "role": "user",
                    "content": raw_msg_input
                }),
            )
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
        (raw_msg_input, udoc, prior_msgs)
    };

    // Load attachments linked via body["attachmentIds"] or conversation
    let mut attachment_texts = Vec::new();
    let att_ids: Vec<String> = body["attachmentIds"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if let Ok(all_atts) = state
        .db
        .backend
        .find("FileAttachment", json!({ "conversationId": conv_id, "organizationId": ctx.organization_id }), QueryOptions::default())
        .await
    {
        for a in all_atts {
            let aid = a["_id"].as_str().unwrap_or("");
            if att_ids.is_empty() || att_ids.iter().any(|x| x == aid) {
                attachment_texts.push(json!({
                    "id": aid,
                    "filename": a["filename"],
                    "mimeType": a["mimeType"],
                    "kind": a["kind"],
                    "extractedText": a["extractedText"],
                    "imageDataUrl": a["imageDataUrl"]
                }));
            }
        }
    }

    let agents = state
        .db
        .backend
        .find(
            "AgentConfiguration",
            json!({ "organizationId": ctx.organization_id, "enabled": true }),
            QueryOptions::default(),
        )
        .await
        .unwrap_or_default();
    let chosen_agent_doc = body["agentSlug"]
        .as_str()
        .and_then(|slug| agents.iter().find(|a| a["slug"].as_str() == Some(slug)))
        .or_else(|| body["agentId"].as_str().and_then(|aid| agents.iter().find(|a| a["_id"].as_str() == Some(aid))))
        .or_else(|| agents.iter().find(|a| a["slug"].as_str() == Some("zytherion-core")))
        .or_else(|| agents.first());
    let agent_id_str = chosen_agent_doc
        .and_then(|d| d["_id"].as_str())
        .unwrap_or("zytherion-core")
        .to_string();
    let agent = chosen_agent_doc
        .map(agent_spec_from_doc)
        .unwrap_or_else(|| default_zytherion_agents().into_iter().next().unwrap());

    if let Some(tx) = &tx_events {
        let meta = json!({
            "conversationId": conv_id,
            "conversationTitle": conv["title"],
            "userMessageId": user_msg_doc["_id"],
            "agentId": agent_id_str,
            "agentName": agent.name,
        });
        let _ = tx.send(Ok(Event::default().event("meta").data(meta.to_string()))).await;
    }

    let org_settings = state
        .db
        .backend
        .find_one("OrganizationSettings", json!({ "organizationId": ctx.organization_id }))
        .await
        .ok()
        .flatten();
    let org_allows_web = org_settings
        .as_ref()
        .and_then(|s| s["allowExternalWebSearch"].as_bool())
        .unwrap_or(true);
    let conv_allows_web = conv["contextSettings"]["includeWebSearch"].as_bool().unwrap_or(true);
    let allow_web = org_allows_web && conv_allows_web;
    if !org_allows_web && agent.tool_permissions.web_search {
        let _ = state
            .db
            .backend
            .create(
                "AuditLog",
                json!({
                    "organizationId": ctx.organization_id,
                    "actorUserId": ctx.user_id,
                    "action": "tool.blocked_org_policy",
                    "targetType": "conversation",
                    "targetId": conv_id,
                    "metadata": { "tool": "web_search" }
                }),
            )
            .await;
    }

    let fallback_enabled = body["fallbackEnabled"]
        .as_bool()
        .or_else(|| conv["contextSettings"]["fallbackEnabled"].as_bool())
        .or_else(|| org_settings.as_ref().and_then(|s| s["fallbackEnabled"].as_bool()))
        .unwrap_or(true);

    let (org_driver, configured_providers) = build_org_driver(state, &ctx.organization_id).await;

    let raw_req_provider = body["providerKey"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let raw_req_model = body["modelId"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let is_auto = raw_req_model == Some("auto")
        || body["modelSelectionMode"].as_str() == Some("auto") && raw_req_model.is_none();

    let (req_provider, req_model) = if is_auto {
        let catalog = default_model_catalog();
        let enabled_refs: Vec<&str> = configured_providers.iter().map(|s| s.as_str()).collect();
        let hints = RoutingHints {
            preferred_category: Some(agent.category.clone()),
            requires_vision: attachment_texts.iter().any(|a| a["kind"].as_str() == Some("image")),
            requires_tools: agent.allow_tools,
            requires_reasoning: agent.slug.contains("research") || agent.slug.contains("analyst"),
            estimated_prompt_tokens: (raw_msg.len() / 4) as u32,
            prefer_low_cost: true,
        };
        if let Some(chosen) = select_automatic_model(&catalog, &enabled_refs, &hints) {
            (chosen.provider_key.clone(), chosen.model_identifier.clone())
        } else {
            (
                raw_req_provider.unwrap_or(&agent.provider_key).to_string(),
                agent.model_id.clone(),
            )
        }
    } else {
        (
            raw_req_provider.unwrap_or(&agent.provider_key).to_string(),
            raw_req_model.unwrap_or(&agent.model_id).to_string(),
        )
    };

    let mut candidates = vec![LlmCallConfig {
        provider_key: req_provider.clone(),
        model_id: req_model.clone(),
        temperature: Some(agent.temperature),
        max_tokens: Some(agent.max_tokens),
        reasoning_effort: None,
        json_mode: false,
    }];
    if fallback_enabled {
        candidates.push(LlmCallConfig {
            provider_key: "openrouter".into(),
            model_id: "openrouter/free".into(),
            temperature: Some(agent.temperature),
            max_tokens: Some(1500),
            reasoning_effort: None,
            json_mode: false,
        });
        candidates.push(LlmCallConfig {
            provider_key: "openrouter".into(),
            model_id: "google/gemma-4-31b-it:free".into(),
            temperature: Some(agent.temperature),
            max_tokens: Some(1500),
            reasoning_effort: None,
            json_mode: false,
        });
    }

    let mut agent_perms = BTreeMap::new();
    agent_perms.insert("webSearch".into(), agent.tool_permissions.web_search && allow_web);
    agent_perms.insert("attachmentReader".into(), agent.tool_permissions.attachment_reader);
    agent_perms.insert("projectContext".into(), agent.tool_permissions.project_context);
    agent_perms.insert("workspaceMetrics".into(), agent.tool_permissions.workspace_metrics);
    agent_perms.insert(
        "specialistDelegation".into(),
        agent.tool_permissions.specialist_delegation && ctx.is_platform_admin,
    );

    let metrics_snapshot = if agent.tool_permissions.workspace_metrics {
        let recs = state
            .db
            .backend
            .find("UsageRecord", json!({ "organizationId": ctx.organization_id }), QueryOptions::default())
            .await
            .unwrap_or_default();
        Some(json!({ "totalOrganizationRequests": recs.len() }))
    } else {
        None
    };

    let exec_ctx = ToolExecContext {
        call_id: "turn".into(),
        policy: ToolCallerPolicy {
            organization_id: ctx.organization_id.clone(),
            user_id: Some(ctx.user_id.clone()),
            user_role: ctx.membership_role.clone(),
            is_platform_admin: ctx.is_platform_admin,
            allow_external_web_search: allow_web,
            agent_permissions: agent_perms,
        },
        attachment_texts,
        project_snapshot,
        metrics_snapshot,
        http_client: reqwest::Client::new(),
        tavily_api_key: state.config.tavily_api_key.clone(),
        serper_api_key: state.config.serper_api_key.clone(),
    };

    let sess = Session::new(
        state.kernel.clone(),
        SessionHeader::new(format!("sess_{conv_id}"), Utc::now().timestamp_millis()),
        vec![],
    )
    .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    // Replay persisted conversation messages into Session before current turn
    for hm in &history_msgs {
        let role_str = hm["role"].as_str().unwrap_or("user");
        let content_str = hm["content"].as_str().unwrap_or("");
        if content_str.is_empty() {
            continue;
        }
        let ev_type = if role_str == "assistant" {
            "assistant/message"
        } else {
            "user/message"
        };
        let _ = sess.append(SessionEventInput {
            event_type: ev_type.into(),
            time: None,
            data: json!({
                "role": role_str,
                "content": [{ "type": "text", "text": content_str }]
            }),
            surface_op: Some(SurfaceOp::append()),
            source_event_seqs: None,
            ignorable: None,
        });
    }

    if let Some(tx) = &tx_events {
        if agent.show_task_plan {
            let _ = tx
                .send(Ok(Event::default().event("plan").data(
                    json!({
                        "agentId": agent_id_str,
                        "agentName": agent.name,
                        "steps": ["Review context", "Check tools", "Synthesize response"]
                    })
                    .to_string(),
                )))
                .await;
        }
    }

    let turn_res = match org_driver
        .run_turn(
            &sess,
            &agent,
            &raw_msg,
            candidates,
            &exec_ctx,
            cancel.clone(),
            ctx.is_platform_admin,
            0,
        )
        .await
    {
        Ok(res) => res,
        Err(e) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let raw_err = e.to_string();
            let is_cancelled = cancel.is_cancelled() || raw_err.to_lowercase().contains("cancel") || raw_err.to_lowercase().contains("abort");
            let status_label = if is_cancelled { "aborted" } else { "error" };
            let err_code = if is_cancelled { "request_aborted" } else { "PROVIDER_UNAVAILABLE" };
            let _ = state
                .db
                .backend
                .create(
                    "UsageRecord",
                    json!({
                        "organizationId": ctx.organization_id,
                        "userId": ctx.user_id,
                        "conversationId": conv_id,
                        "agentId": agent_id_str,
                        "providerKey": req_provider,
                        "modelId": req_model,
                        "requestedModelId": req_model,
                        "latencyMs": latency_ms,
                        "errorCode": err_code,
                        "status": status_label
                    }),
                )
                .await;
            let msg = if ctx.is_platform_admin {
                raw_err.clone()
            } else {
                "The selected AI model is currently unavailable. Please try another model or contact your workspace administrator.".to_string()
            };
            let diag = if ctx.is_platform_admin { json!({ "detail": raw_err }) } else { Value::Null };
            let http_status = if is_cancelled { StatusCode::BAD_REQUEST } else { StatusCode::SERVICE_UNAVAILABLE };
            return Err(api_err_with_code(http_status, msg, err_code, diag));
        }
    };

    let fallback_used = turn_res.fallback_banner.is_some();
    let fallback_reason = turn_res
        .fallback_banner
        .as_ref()
        .and_then(|b| b["reason"].as_str())
        .map(str::to_string);

    if let Some(tx) = &tx_events {
        if let Some(fb) = &turn_res.fallback_banner {
            let _ = tx
                .send(Ok(Event::default().event("fallback").data(
                    json!({
                        "fromModelId": req_model,
                        "toModelId": turn_res.model_used.model_id,
                        "reason": fb["reason"]
                    })
                    .to_string(),
                )))
                .await;
        }
        for tu in &turn_res.tools_used {
            let _ = tx
                .send(Ok(Event::default().event("tool").data(
                    json!({
                        "id": tu.call_id,
                        "tool": tu.tool_name,
                        "status": if tu.ok { "completed" } else { "error" },
                        "durationMs": tu.duration_ms,
                        "summary": tu.content.chars().take(160).collect::<String>()
                    })
                    .to_string(),
                )))
                .await;
        }
        if !turn_res.reasoning.is_empty() {
            let _ = tx
                .send(Ok(Event::default()
                    .event("reasoning")
                    .data(json!({ "text": turn_res.reasoning }).to_string())))
                .await;
        }
        if !turn_res.content.is_empty() {
            let chars: Vec<char> = turn_res.content.chars().collect();
            for chunk in chars.chunks(24) {
                if cancel.is_cancelled() {
                    break;
                }
                let s: String = chunk.iter().collect();
                let _ = tx
                    .send(Ok(Event::default()
                        .event("delta")
                        .data(json!({ "text": s }).to_string())))
                    .await;
            }
        }
    }

    let latency_ms = started.elapsed().as_millis() as u64;
    let catalog = default_model_catalog();
    let matched_cat = catalog
        .iter()
        .find(|m| m.model_identifier == turn_res.model_used.model_id);
    let est_cost = compute_estimated_cost(
        matched_cat,
        turn_res.total_usage.prompt_tokens,
        turn_res.total_usage.completion_tokens,
    );

    let asst_msg_doc = state
        .db
        .backend
        .create(
            "Message",
            json!({
                "organizationId": ctx.organization_id,
                "conversationId": conv_id,
                "userId": ctx.user_id,
                "role": "assistant",
                "content": turn_res.content,
                "providerKey": turn_res.model_used.provider_key,
                "modelId": turn_res.model_used.model_id,
                "requestedModelId": req_model,
                "fallbackUsed": fallback_used,
                "fallbackReason": fallback_reason,
                "agentId": agent_id_str,
                "agentName": agent.name,
                "usage": {
                    "inputTokens": turn_res.total_usage.prompt_tokens,
                    "outputTokens": turn_res.total_usage.completion_tokens,
                    "totalTokens": turn_res.total_usage.total_tokens,
                    "estimatedCostUsd": est_cost,
                    "latencyMs": latency_ms,
                    "tokenSource": if turn_res.total_usage.total_tokens > 0 { "provider_reported" } else { "unavailable" }
                }
            }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    let new_msg_count = history_msgs.len() + 2;
    let _ = state
        .db
        .backend
        .update_one(
            "Conversation",
            json!({ "_id": conv_id }),
            json!({ "lastMessageAt": Utc::now().to_rfc3339(), "messageCount": new_msg_count }),
        )
        .await;

    let msg_id = asst_msg_doc["_id"].as_str().unwrap_or("");
    let _ = state
        .db
        .backend
        .create(
            "UsageRecord",
            json!({
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id,
                "conversationId": conv_id,
                "messageId": msg_id,
                "agentId": agent_id_str,
                "providerKey": turn_res.model_used.provider_key,
                "modelId": turn_res.model_used.model_id,
                "requestedModelId": req_model,
                "fallbackUsed": fallback_used,
                "inputTokens": turn_res.total_usage.prompt_tokens,
                "outputTokens": turn_res.total_usage.completion_tokens,
                "totalTokens": turn_res.total_usage.total_tokens,
                "estimatedCostUsd": est_cost,
                "costType": "estimated",
                "latencyMs": latency_ms,
                "tokenSource": if turn_res.total_usage.total_tokens > 0 { "provider_reported" } else { "unavailable" },
                "status": if fallback_used { "fallback_success" } else { "success" }
            }),
        )
        .await;

    let payload = json!({
        "conversationId": conv_id,
        "conversationTitle": conv["title"],
        "message": with_id_alias(asst_msg_doc),
        "reply": turn_res.content,
        "providerKey": turn_res.model_used.provider_key,
        "modelId": turn_res.model_used.model_id,
        "requestedProviderKey": req_provider,
        "requestedModelId": req_model,
        "fallbackUsed": fallback_used,
        "fallbackReason": fallback_reason,
        "executionSummary": {
            "toolsUsed": turn_res.tools_used.len(),
            "latencyMs": latency_ms
        },
        "usage": {
            "promptTokens": turn_res.total_usage.prompt_tokens,
            "completionTokens": turn_res.total_usage.completion_tokens,
            "totalTokens": turn_res.total_usage.total_tokens,
            "estimatedCostUsd": est_cost
        }
    });

    if let Some(tx) = &tx_events {
        let _ = tx
            .send(Ok(Event::default().event("done").data(payload.to_string())))
            .await;
    }

    Ok(payload)
}

pub async fn chat_json(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    state
        .chat_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let payload = execute_prepared_turn(&state, &ctx, &body, None, CancellationToken::new()).await?;
    Ok(Json(payload))
}

pub async fn chat_stream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    state
        .chat_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(32);
    let cancel = CancellationToken::new();
    let cancel_disconnect = cancel.clone();
    let tx_close = tx.clone();

    tokio::spawn(async move {
        tx_close.closed().await;
        cancel_disconnect.cancel();
    });

    tokio::spawn(async move {
        if let Err((status, Json(err_val))) =
            execute_prepared_turn(&state, &ctx, &body, Some(tx.clone()), cancel).await
        {
            let _ = tx
                .send(Ok(Event::default().event("error").data(
                    json!({
                        "statusCode": status.as_u16(),
                        "message": err_val["message"],
                        "code": err_val["code"],
                        "diagnostics": err_val["diagnostics"]
                    })
                    .to_string(),
                )))
                .await;
        }
    });

    Ok(Sse::new(ReceiverStream::new(rx)).keep_alive(KeepAlive::default()))
}
