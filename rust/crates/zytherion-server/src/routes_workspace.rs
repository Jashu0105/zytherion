#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use zytherion_db::QueryOptions;
use zytherion_security::{
    decrypt_secret_with_migration, encrypt_secret, sanitize_filename, validate_image_upload,
    validate_outbound_url, validate_text_upload, RuntimeConfig,
};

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

fn with_id_aliases(docs: Vec<Value>) -> Vec<Value> {
    docs.into_iter().map(with_id_alias).collect()
}

fn mask_api_key_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() <= 8 {
        return "••••••••".into();
    }
    let prefix: String = trimmed.chars().take(6).collect();
    let suffix: String = trimmed
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{prefix}...{suffix}")
}

async fn write_audit_log(
    state: &AppState,
    ctx: &AuthOrgContext,
    action: &str,
    target_type: &str,
    target_id: &str,
    metadata: Value,
) {
    let _ = state
        .db
        .backend
        .create(
            "AuditLog",
            json!({
                "organizationId": ctx.organization_id,
                "actorUserId": ctx.user_id,
                "action": action,
                "targetType": target_type,
                "targetId": target_id,
                "metadata": metadata
            }),
        )
        .await;
}

pub async fn health(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let mode = state.db.mode();
    let ping_res = tokio::time::timeout(Duration::from_secs(3), state.db.backend.ping()).await;
    let db_reachable = matches!(ping_res, Ok(Ok(())));
    let mongo_ok = mode == "mongodb" && db_reachable;
    let status_code = if db_reachable {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let db_info = json!({
        "mode": mode,
        "mongoConfigured": mongo_ok,
        "connected": db_reachable
    });
    (
        status_code,
        Json(json!({
            "status": if db_reachable { "ok" } else { "degraded" },
            "product": "Zytherion AI",
            "organization": "Zytherion Technologies",
            "tagline": "Intelligence. Without Limits.",
            "database": db_info,
            "timestamp": Utc::now().to_rfc3339()
        })),
    )
}

// ---------------------------------------------------------------------------
// Organization, Audit Logs & Projects
// ---------------------------------------------------------------------------

pub async fn get_org(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let raw_settings = state
        .db
        .backend
        .find_one("OrganizationSettings", json!({ "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    let settings = if ctx.is_platform_admin {
        raw_settings
    } else {
        raw_settings.map(|mut s| {
            if let Some(obj) = s.as_object_mut() {
                obj.remove("defaultProviderKey");
                obj.remove("defaultModelId");
                obj.remove("fallbackChain");
                obj.remove("retentionDays");
            }
            s
        })
    };

    let members = state
        .db
        .backend
        .find(
            "OrganizationMembership",
            json!({ "organizationId": ctx.organization_id, "status": "active" }),
            QueryOptions::default(),
        )
        .await
        .unwrap_or_default();

    let all_projects = state
        .db
        .backend
        .find(
            "Project",
            json!({ "organizationId": ctx.organization_id, "archived": false }),
            QueryOptions::default(),
        )
        .await
        .unwrap_or_default();
    let visible_projects: Vec<Value> = all_projects
        .into_iter()
        .filter(|p| {
            p["experienceMode"].as_str() != Some("personal")
                || p["ownerUserId"].as_str() == Some(ctx.user_id.as_str())
        })
        .map(with_id_alias)
        .collect();

    let is_org_admin = matches!(ctx.membership_role.as_str(), "owner" | "admin");
    Ok(Json(json!({
        "organization": with_id_alias(ctx.organization.clone()),
        "membership": {
            "role": ctx.membership_role,
            "isPlatformAdmin": ctx.is_platform_admin
        },
        "permissions": {
            "isPlatformAdmin": ctx.is_platform_admin,
            "canManageProviders": ctx.is_platform_admin,
            "canManageOrg": is_org_admin,
            "canWriteWorkspace": ctx.membership_role != "viewer"
        },
        "memberCount": members.len(),
        "projects": visible_projects,
        "experiences": ["personal", "business"],
        "settings": settings
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgSettingsUpdateDto {
    pub default_experience_mode: Option<String>,
    pub default_provider_key: Option<String>,
    pub default_model_id: Option<String>,
    pub fallback_enabled: Option<bool>,
    pub fallback_chain: Option<Vec<Value>>,
    pub allow_custom_agents: Option<bool>,
    pub allow_external_web_search: Option<bool>,
    pub retention_days: Option<u64>,
    pub collaboration_enabled: Option<bool>,
}

pub async fn put_org_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(dto): Json<OrgSettingsUpdateDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    state
        .admin_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    if !matches!(ctx.membership_role.as_str(), "owner" | "admin") {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Insufficient organization permissions for this administrative action.",
        ));
    }
    let mut patch = Map::new();
    if let Some(v) = dto.default_experience_mode { patch.insert("defaultExperienceMode".into(), json!(v)); }
    if let Some(v) = dto.default_provider_key { patch.insert("defaultProviderKey".into(), json!(v)); }
    if let Some(v) = dto.default_model_id { patch.insert("defaultModelId".into(), json!(v)); }
    if let Some(v) = dto.fallback_enabled { patch.insert("fallbackEnabled".into(), json!(v)); }
    if let Some(v) = dto.fallback_chain { patch.insert("fallbackChain".into(), json!(v)); }
    if let Some(v) = dto.allow_custom_agents { patch.insert("allowCustomAgents".into(), json!(v)); }
    if let Some(v) = dto.allow_external_web_search { patch.insert("allowExternalWebSearch".into(), json!(v)); }
    if let Some(days) = dto.retention_days {
        if !(7..=3650).contains(&days) {
            return Err(api_err(StatusCode::BAD_REQUEST, "retentionDays must be between 7 and 3650."));
        }
        patch.insert("retentionDays".into(), json!(days));
    }
    if let Some(v) = dto.collaboration_enabled { patch.insert("collaborationEnabled".into(), json!(v)); }

    let updated = state
        .db
        .backend
        .update_one(
            "OrganizationSettings",
            json!({ "organizationId": ctx.organization_id }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    write_audit_log(
        &state,
        &ctx,
        "org.settings.updated",
        "organization_settings",
        &ctx.organization_id,
        json!({}),
    )
    .await;

    Ok(Json(json!({ "message": "Organization settings updated", "settings": updated })))
}

pub async fn get_audit_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    if !matches!(ctx.membership_role.as_str(), "owner" | "admin") {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Insufficient organization permissions for this administrative action.",
        ));
    }
    let logs = state
        .db
        .backend
        .find(
            "AuditLog",
            json!({ "organizationId": ctx.organization_id }),
            QueryOptions {
                sort: Some(("createdAt".into(), -1)),
                limit: Some(50),
            },
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    Ok(Json(json!({ "logs": with_id_aliases(logs) })))
}

pub async fn list_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let exp_filter = q.get("experienceMode").map(|s| s.trim());
    let all = state
        .db
        .backend
        .find(
            "Project",
            json!({ "organizationId": ctx.organization_id, "archived": false }),
            QueryOptions::default(),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    let visible: Vec<Value> = all
        .into_iter()
        .filter(|p| {
            p["experienceMode"].as_str() != Some("personal")
                || p["ownerUserId"].as_str() == Some(ctx.user_id.as_str())
        })
        .filter(|p| match exp_filter {
            Some(mode) if !mode.is_empty() => {
                let pm = p["experienceMode"].as_str().unwrap_or("personal");
                pm == mode || pm == "shared" || pm == "both"
            }
            _ => true,
        })
        .map(with_id_alias)
        .collect();
    Ok(Json(json!({ "projects": visible })))
}

pub async fn create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let name = body["name"].as_str().unwrap_or("").trim();
    if name.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Project name is required."));
    }
    let doc = state
        .db
        .backend
        .create(
            "Project",
            json!({
                "organizationId": ctx.organization_id,
                "ownerUserId": ctx.user_id,
                "name": name,
                "description": body["description"].as_str().unwrap_or(""),
                "experienceMode": body["experienceMode"].as_str().unwrap_or("personal"),
                "color": body["color"].as_str().unwrap_or("#3478F6"),
                "instructions": body["instructions"].as_str().unwrap_or(""),
                "sharedKnowledgeNotes": body["sharedKnowledgeNotes"].as_str().unwrap_or(""),
                "archived": false
            }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    let doc_id = doc["_id"].as_str().unwrap_or("");
    write_audit_log(&state, &ctx, "project.created", "project", doc_id, json!({ "name": name })).await;
    Ok((StatusCode::CREATED, Json(json!({ "project": with_id_alias(doc) }))))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpdateDto {
    pub name: Option<String>,
    pub description: Option<String>,
    pub experience_mode: Option<String>,
    pub color: Option<String>,
    pub instructions: Option<String>,
    pub shared_knowledge_notes: Option<String>,
    pub archived: Option<bool>,
}

fn can_mutate_project(existing: &Value, ctx: &AuthOrgContext) -> bool {
    let is_owner = existing["ownerUserId"].as_str() == Some(ctx.user_id.as_str());
    let is_org_admin = matches!(ctx.membership_role.as_str(), "owner" | "admin");
    if existing["experienceMode"].as_str() == Some("personal") {
        // Strictly owner-only for personal projects (or orphan if ownerUserId empty & org admin)
        let owner_empty = existing["ownerUserId"].as_str().is_none_or(|s| s.is_empty());
        return is_owner || (owner_empty && is_org_admin);
    }
    is_owner || is_org_admin
}

pub async fn update_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(dto): Json<ProjectUpdateDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let existing = state
        .db
        .backend
        .find_one("Project", json!({ "_id": id, "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Project not found."))?;
    if !can_mutate_project(&existing, &ctx) {
        return Err(api_err(StatusCode::FORBIDDEN, "You do not have permission to modify this project."));
    }
    let mut patch = Map::new();
    if let Some(v) = dto.name { patch.insert("name".into(), json!(v)); }
    if let Some(v) = dto.description { patch.insert("description".into(), json!(v)); }
    if let Some(v) = dto.experience_mode { patch.insert("experienceMode".into(), json!(v)); }
    if let Some(v) = dto.color { patch.insert("color".into(), json!(v)); }
    if let Some(v) = dto.instructions { patch.insert("instructions".into(), json!(v)); }
    if let Some(v) = dto.shared_knowledge_notes { patch.insert("sharedKnowledgeNotes".into(), json!(v)); }
    if let Some(v) = dto.archived { patch.insert("archived".into(), json!(v)); }
    let updated = state
        .db
        .backend
        .update_one(
            "Project",
            json!({ "_id": id, "organizationId": ctx.organization_id }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Project not found."))?;
    write_audit_log(&state, &ctx, "project.updated", "project", &id, json!({})).await;
    Ok(Json(json!({ "project": with_id_alias(updated) })))
}

pub async fn delete_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let existing = state
        .db
        .backend
        .find_one("Project", json!({ "_id": id, "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Project not found."))?;
    if !can_mutate_project(&existing, &ctx) {
        return Err(api_err(StatusCode::FORBIDDEN, "You do not have permission to delete this project."));
    }
    let deleted = state
        .db
        .backend
        .delete_one("Project", json!({ "_id": id, "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    if deleted == 0 {
        return Err(api_err(StatusCode::NOT_FOUND, "Project not found."));
    }
    write_audit_log(&state, &ctx, "project.deleted", "project", &id, json!({})).await;
    Ok(Json(json!({ "message": "Project deleted." })))
}

// ---------------------------------------------------------------------------
// Usage & Telemetry (`/api/usage/summary`)
// ---------------------------------------------------------------------------

pub async fn usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let days: i64 = q
        .get("days")
        .and_then(|d| d.parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(1, 365);
    let org_scope = q.get("scope").map(|s| s == "organization").unwrap_or(false);
    if org_scope && !matches!(ctx.membership_role.as_str(), "owner" | "admin") {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Organization-wide usage scope requires owner or admin privileges.",
        ));
    }

    let filter = if org_scope {
        json!({ "organizationId": ctx.organization_id })
    } else {
        json!({ "organizationId": ctx.organization_id, "userId": ctx.user_id })
    };
    let all_recs = state
        .db
        .backend
        .find("UsageRecord", filter, QueryOptions { sort: Some(("createdAt".into(), -1)), limit: None })
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    let cutoff = Utc::now() - chrono::Duration::days(days);
    let recs: Vec<Value> = all_recs
        .into_iter()
        .filter(|r| {
            r["createdAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Utc) >= cutoff)
                .unwrap_or(true)
        })
        .collect();

    let total_reqs = recs.len();
    let mut successful_reqs = 0usize;
    let mut fallback_reqs = 0usize;
    let mut error_reqs = 0usize;
    let mut latency_sum = 0u64;
    let mut latency_count = 0u64;
    let mut reqs_with_tokens = 0usize;
    let mut in_tokens = 0u64;
    let mut out_tokens = 0u64;
    let mut total_tokens = 0u64;
    let mut reqs_with_cost = 0usize;
    let mut total_cost = 0.0f64;

    let mut by_provider: BTreeMap<String, (usize, u64, f64)> = BTreeMap::new();
    let mut by_model: BTreeMap<String, (String, usize, u64, f64)> = BTreeMap::new();

    for r in &recs {
        let status = r["status"].as_str().unwrap_or("success");
        if status == "error" || status == "aborted" {
            error_reqs += 1;
        } else {
            successful_reqs += 1;
        }
        if r["fallbackUsed"].as_bool() == Some(true) {
            fallback_reqs += 1;
        }
        if let Some(lat) = r["latencyMs"].as_u64() {
            latency_sum += lat;
            latency_count += 1;
        }
        let it = r["inputTokens"].as_u64().unwrap_or(0);
        let ot = r["outputTokens"].as_u64().unwrap_or(0);
        let tt = r["totalTokens"].as_u64().unwrap_or(it + ot);
        if tt > 0 {
            reqs_with_tokens += 1;
        }
        in_tokens += it;
        out_tokens += ot;
        total_tokens += tt;

        let cost = r["estimatedCostUsd"].as_f64().unwrap_or(0.0);
        if r.get("estimatedCostUsd").and_then(|v| v.as_f64()).is_some() {
            reqs_with_cost += 1;
        }
        total_cost += cost;

        let pk = r["providerKey"].as_str().unwrap_or("openrouter").to_string();
        let entry_p = by_provider.entry(pk.clone()).or_insert((0, 0, 0.0));
        entry_p.0 += 1;
        entry_p.1 += tt;
        entry_p.2 += cost;

        let mid = r["modelId"].as_str().unwrap_or("unknown").to_string();
        let entry_m = by_model.entry(mid).or_insert((pk, 0, 0, 0.0));
        entry_m.1 += 1;
        entry_m.2 += tt;
        entry_m.3 += cost;
    }

    let avg_latency_ms = if latency_count > 0 { latency_sum / latency_count } else { 0 };
    let totals = json!({
        "requests": total_reqs,
        "totalRequests": total_reqs,
        "successfulRequests": successful_reqs,
        "fallbackRequests": fallback_reqs,
        "errorRequests": error_reqs,
        "avgLatencyMs": avg_latency_ms,
        "totalTokens": total_tokens,
        "estimatedCostUsd": total_cost,
        "measuredUsage": {
            "requestsWithReportedTokens": reqs_with_tokens,
            "inputTokens": in_tokens,
            "outputTokens": out_tokens,
            "totalTokens": total_tokens,
            "note": "Measured from provider response telemetry when reported."
        },
        "estimatedCost": {
            "requestsWithEstimatedCost": reqs_with_cost,
            "totalUsd": total_cost,
            "note": "Estimated from configured catalog pricing."
        }
    });

    let by_provider_vec: Vec<Value> = by_provider
        .into_iter()
        .map(|(pk, (reqs, toks, c))| json!({ "providerKey": pk, "requests": reqs, "totalTokens": toks, "estimatedCostUsd": c }))
        .collect();
    let by_model_vec: Vec<Value> = by_model
        .into_iter()
        .map(|(mid, (pk, reqs, toks, c))| json!({ "modelId": mid, "providerKey": pk, "requests": reqs, "totalTokens": toks, "estimatedCostUsd": c }))
        .collect();
    let recent: Vec<Value> = with_id_aliases(recs.into_iter().take(30).collect());

    Ok(Json(json!({
        "windowDays": days,
        "totals": totals,
        "summary": totals,
        "byProvider": by_provider_vec,
        "byModel": by_model_vec,
        "recentRecords": recent,
        "records": recent
    })))
}

// ---------------------------------------------------------------------------
// Providers & Models (`/api/providers`, `/api/models`)
// ---------------------------------------------------------------------------

fn resolve_provider_key_material(prov: &Value, cfg: &RuntimeConfig) -> (Option<String>, &'static str) {
    if let Some(enc) = prov["encryptedApiKey"].as_str().filter(|s| !s.is_empty()) {
        if let Ok(dec) = decrypt_secret_with_migration(
            enc,
            &cfg.credential_encryption_key,
            &cfg.legacy_credential_keys,
        ) {
            return (Some(dec.plaintext), "database");
        }
    }
    if prov["providerKey"].as_str() == Some("openrouter") {
        if let Some(env_or) = cfg.openrouter_api_key.as_deref().filter(|s| !s.is_empty()) {
            return (Some(env_or.to_string()), "env");
        }
    }
    (None, "none")
}

fn sanitize_provider_doc(mut p: Value, cfg: &RuntimeConfig) -> Value {
    let (raw_key, source) = resolve_provider_key_material(&p, cfg);
    let has_creds = raw_key.is_some();
    let masked = raw_key.as_deref().map(mask_api_key_preview);
    if let Some(obj) = p.as_object_mut() {
        obj.remove("encryptedApiKey");
        obj.insert("hasApiKey".into(), json!(has_creds));
        obj.insert("hasCredentials".into(), json!(has_creds));
        obj.insert("credentialSource".into(), json!(source));
        if let Some(m) = masked {
            obj.insert("maskedKey".into(), json!(m));
        }
        if has_creds && obj.get("status").and_then(|v| v.as_str()) == Some("missing_credentials") {
            obj.insert("status".into(), json!("configured"));
        }
    }
    with_id_alias(p)
}

pub async fn list_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    if !ctx.is_platform_admin {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Administrator privileges required for provider configuration and API key management.",
        ));
    }
    let providers = state
        .db
        .backend
        .find("AIProvider", json!({ "organizationId": ctx.organization_id }), QueryOptions::default())
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    let sanitized: Vec<Value> = providers
        .into_iter()
        .map(|p| sanitize_provider_doc(p, &state.config))
        .collect();
    Ok(Json(json!({ "providers": sanitized })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateDto {
    pub api_key: Option<String>,
    pub clear_key: Option<bool>,
    pub base_url: Option<String>,
    pub enabled: Option<bool>,
    pub label: Option<String>,
    pub organization_header: Option<String>,
    pub test_connection: Option<bool>,
}

async fn run_live_provider_probe(provider_key: &str, base_url: &str, api_key: &str) -> Result<usize, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let clean_base = base_url.trim_end_matches('/');
    let url = match provider_key {
        "anthropic" => format!("{clean_base}/models"),
        "gemini" => format!("{clean_base}/models"),
        _ => format!("{clean_base}/models"),
    };
    let mut req = client.get(&url);
    match provider_key {
        "anthropic" => {
            req = req.header("x-api-key", api_key).header("anthropic-version", "2023-06-01");
        }
        "gemini" => {
            req = req.header("x-goog-api-key", api_key);
        }
        _ => {
            if !api_key.is_empty() {
                req = req.bearer_auth(api_key);
            }
        }
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("HTTP {status}: {}", body.chars().take(160).collect::<String>()));
    }
    let payload: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    let count = payload["data"]
        .as_array()
        .or_else(|| payload["models"].as_array())
        .map(|a| a.len())
        .unwrap_or(1);
    Ok(count.max(1))
}

pub async fn update_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider_key): Path<String>,
    Json(dto): Json<ProviderUpdateDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    state
        .admin_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    if !ctx.is_platform_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "Administrator privileges required."));
    }
    let mut patch = Map::new();
    if let Some(raw_url) = dto.base_url.as_deref() {
        let trimmed = raw_url.trim();
        if trimmed.is_empty() {
            patch.insert("baseUrl".into(), json!(""));
        } else {
            let validated = validate_outbound_url(trimmed)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?;
            patch.insert("baseUrl".into(), json!(validated));
        }
    }
    if dto.clear_key == Some(true) {
        patch.insert("encryptedApiKey".into(), Value::Null);
        patch.insert("status".into(), json!("missing_credentials"));
        patch.insert("lastError".into(), Value::Null);
    } else if let Some(raw_key) = dto.api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let enc = encrypt_secret(raw_key, &state.config.credential_encryption_key)
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
        patch.insert("encryptedApiKey".into(), json!(enc));
        patch.insert("status".into(), json!("configured"));
        patch.insert("lastError".into(), Value::Null);
    }
    if let Some(v) = dto.enabled { patch.insert("enabled".into(), json!(v)); }
    if let Some(v) = dto.label { patch.insert("label".into(), json!(v)); }
    if let Some(v) = dto.organization_header { patch.insert("organizationHeader".into(), json!(v)); }

    let mut updated = state
        .db
        .backend
        .update_one(
            "AIProvider",
            json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Provider not found"))?;

    if dto.test_connection == Some(true) {
        if let (Some(raw_key), _) = resolve_provider_key_material(&updated, &state.config) {
            let base = updated["baseUrl"].as_str().unwrap_or("https://openrouter.ai/api/v1");
            if validate_outbound_url(base).is_ok() {
                match run_live_provider_probe(&provider_key, base, &raw_key).await {
                    Ok(cnt) => {
                        if let Ok(Some(u2)) = state
                            .db
                            .backend
                            .update_one(
                                "AIProvider",
                                json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
                                json!({ "status": "connected", "lastCheckedAt": Utc::now().to_rfc3339(), "lastError": null, "remoteModelCount": cnt }),
                            )
                            .await
                        {
                            updated = u2;
                        }
                    }
                    Err(err_msg) => {
                        if let Ok(Some(u2)) = state
                            .db
                            .backend
                            .update_one(
                                "AIProvider",
                                json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
                                json!({ "status": "error", "lastCheckedAt": Utc::now().to_rfc3339(), "lastError": err_msg }),
                            )
                            .await
                        {
                            updated = u2;
                        }
                    }
                }
            }
        }
    }

    write_audit_log(
        &state,
        &ctx,
        "provider.updated",
        "ai_provider",
        &provider_key,
        json!({ "cleared": dto.clear_key == Some(true) }),
    )
    .await;

    Ok(Json(json!({ "provider": sanitize_provider_doc(updated, &state.config) })))
}

pub async fn test_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider_key): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    if !ctx.is_platform_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "Administrator privileges required."));
    }
    let prov = state
        .db
        .backend
        .find_one(
            "AIProvider",
            json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Provider not found"))?;

    let (raw_key_opt, _) = resolve_provider_key_material(&prov, &state.config);
    let Some(raw_key) = raw_key_opt else {
        let _ = state
            .db
            .backend
            .update_one(
                "AIProvider",
                json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
                json!({ "status": "missing_credentials", "lastCheckedAt": Utc::now().to_rfc3339() }),
            )
            .await;
        return Ok(Json(json!({
            "ok": false,
            "providerKey": provider_key,
            "status": "missing_credentials",
            "remoteModelCount": 0,
            "provider": {
                "providerKey": provider_key,
                "status": "missing_credentials",
                "hasApiKey": false,
                "hasCredentials": false
            }
        })));
    };

    let base = prov["baseUrl"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(match provider_key.as_str() {
            "openrouter" => "https://openrouter.ai/api/v1",
            "openai" => "https://api.openai.com/v1",
            "anthropic" => "https://api.anthropic.com/v1",
            "gemini" => "https://generativelanguage.googleapis.com/v1beta",
            _ => "http://localhost:11434/v1",
        });

    validate_outbound_url(base).map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?;

    match run_live_provider_probe(&provider_key, base, &raw_key).await {
        Ok(cnt) => {
            let updated = state
                .db
                .backend
                .update_one(
                    "AIProvider",
                    json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
                    json!({
                        "status": "connected",
                        "lastCheckedAt": Utc::now().to_rfc3339(),
                        "lastError": null,
                        "remoteModelCount": cnt
                    }),
                )
                .await
                .ok()
                .flatten()
                .unwrap_or(prov);
            Ok(Json(json!({
                "ok": true,
                "providerKey": provider_key,
                "status": "connected",
                "remoteModelCount": cnt,
                "provider": sanitize_provider_doc(updated, &state.config)
            })))
        }
        Err(err_msg) => {
            let updated = state
                .db
                .backend
                .update_one(
                    "AIProvider",
                    json!({ "organizationId": ctx.organization_id, "providerKey": provider_key }),
                    json!({
                        "status": "error",
                        "lastCheckedAt": Utc::now().to_rfc3339(),
                        "lastError": err_msg
                    }),
                )
                .await
                .ok()
                .flatten()
                .unwrap_or(prov);
            Ok(Json(json!({
                "ok": false,
                "providerKey": provider_key,
                "status": "error",
                "error": err_msg,
                "remoteModelCount": 0,
                "provider": sanitize_provider_doc(updated, &state.config)
            })))
        }
    }
}

pub async fn list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let refresh = q.get("refresh").map(|v| v == "true").unwrap_or(false);
    if refresh && !ctx.is_platform_admin {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Administrator privileges required to refresh provider model catalog.",
        ));
    }
    let include_all = q.get("includeAll").map(|v| v == "true").unwrap_or(false) && ctx.is_platform_admin;

    let mut models = state
        .db
        .backend
        .find(
            "AIModel",
            json!({ "organizationId": ctx.organization_id, "enabled": true }),
            QueryOptions {
                sort: Some(("sortOrder".into(), 1)),
                limit: None,
            },
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    let providers = state
        .db
        .backend
        .find(
            "AIProvider",
            json!({ "organizationId": ctx.organization_id, "enabled": true }),
            QueryOptions::default(),
        )
        .await
        .unwrap_or_default();

    let mut configured: HashSet<String> = providers
        .into_iter()
        .filter(|p| resolve_provider_key_material(p, &state.config).0.is_some())
        .filter_map(|p| p["providerKey"].as_str().map(str::to_string))
        .collect();
    if state.config.openrouter_api_key.as_deref().is_some_and(|k| !k.is_empty()) {
        configured.insert("openrouter".to_string());
    }

    if !include_all {
        models.retain(|m| {
            m["providerKey"]
                .as_str()
                .is_some_and(|pk| configured.contains(pk))
        });
    }

    let mut cat_set = std::collections::BTreeSet::new();
    let models_out: Vec<Value> = models
        .into_iter()
        .map(|mut m| {
            if let Some(cats) = m["categories"].as_array() {
                for c in cats {
                    if let Some(cs) = c.as_str() {
                        cat_set.insert(cs.to_string());
                    }
                }
            }
            if !ctx.is_platform_admin {
                if let Some(obj) = m.as_object_mut() {
                    obj.remove("providerStatus");
                    obj.remove("providerConfigured");
                    obj.insert("availabilityNote".into(), json!("Available"));
                }
            }
            with_id_alias(m)
        })
        .collect();

    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .ok()
        .flatten();
    let org_settings = state
        .db
        .backend
        .find_one("OrganizationSettings", json!({ "organizationId": ctx.organization_id }))
        .await
        .ok()
        .flatten();

    let defaults = json!({
        "userDefaultProviderKey": prefs.as_ref().and_then(|p| p["defaultProviderKey"].as_str()).unwrap_or("openrouter"),
        "userDefaultModelId": prefs.as_ref().and_then(|p| p["defaultModelId"].as_str()).unwrap_or("openai/gpt-4o-mini"),
        "autoModelSelection": prefs.as_ref().and_then(|p| p["autoModelSelection"].as_bool()).unwrap_or(true),
        "orgDefaultProviderKey": org_settings.as_ref().and_then(|s| s["defaultProviderKey"].as_str()).unwrap_or("openrouter"),
        "orgDefaultModelId": org_settings.as_ref().and_then(|s| s["defaultModelId"].as_str()).unwrap_or("openai/gpt-4o-mini"),
    });

    let available_categories: Vec<String> = cat_set.into_iter().collect();

    Ok(Json(json!({
        "models": models_out,
        "availableCategories": available_categories,
        "defaults": defaults
    })))
}

pub async fn create_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    if !ctx.is_platform_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "Administrator privileges required."));
    }
    let pkey = body["providerKey"].as_str().unwrap_or("").trim().to_string();
    let mid = body["modelIdentifier"].as_str().unwrap_or("").trim().to_string();
    if pkey.is_empty() || mid.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "providerKey and modelIdentifier are required."));
    }
    if state
        .db
        .backend
        .find_one(
            "AIModel",
            json!({ "organizationId": ctx.organization_id, "providerKey": pkey, "modelIdentifier": mid }),
        )
        .await
        .ok()
        .flatten()
        .is_some()
    {
        return Err(api_err(StatusCode::CONFLICT, "Model already exists in organization catalog."));
    }
    if let Some(obj) = body.as_object_mut() {
        obj.insert("organizationId".into(), json!(ctx.organization_id));
        obj.entry("enabled").or_insert_with(|| json!(true));
    }
    let created = state
        .db
        .backend
        .create("AIModel", body)
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    let all_models = state
        .db
        .backend
        .find("AIModel", json!({ "organizationId": ctx.organization_id, "enabled": true }), QueryOptions::default())
        .await
        .unwrap_or_default();
    Ok((
        StatusCode::CREATED,
        Json(json!({ "model": with_id_alias(created), "models": with_id_aliases(all_models) })),
    ))
}

pub async fn set_default_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    if q.get("refresh").map(|v| v == "true").unwrap_or(false) && !ctx.is_platform_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "Administrator privileges required to refresh."));
    }
    let auto_mode = body["autoMode"].as_bool().unwrap_or(false);
    let org_scope = body["scope"].as_str() == Some("organization");
    if org_scope && !matches!(ctx.membership_role.as_str(), "owner" | "admin") {
        return Err(api_err(StatusCode::FORBIDDEN, "Organization admin privileges required."));
    }

    let provider_key = body["providerKey"].as_str().unwrap_or("openrouter");
    let model_id = body["modelId"].as_str().unwrap_or("openai/gpt-4o-mini");

    if !auto_mode {
        let found = state
            .db
            .backend
            .find_one(
                "AIModel",
                json!({
                    "organizationId": ctx.organization_id,
                    "providerKey": provider_key,
                    "modelIdentifier": model_id,
                    "enabled": true
                }),
            )
            .await
            .ok()
            .flatten();
        if found.is_none() {
            return Err(api_err(StatusCode::NOT_FOUND, "Requested default model not found or unavailable."));
        }
    }

    if org_scope {
        state
            .db
            .backend
            .update_one(
                "OrganizationSettings",
                json!({ "organizationId": ctx.organization_id }),
                json!({ "defaultProviderKey": provider_key, "defaultModelId": model_id }),
            )
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    } else {
        let patch = if auto_mode {
            json!({ "autoModelSelection": true })
        } else {
            json!({ "defaultProviderKey": provider_key, "defaultModelId": model_id, "autoModelSelection": false })
        };
        state
            .db
            .backend
            .update_one("UserPreferences", json!({ "userId": ctx.user_id }), patch)
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    }

    Ok(Json(json!({
        "message": "Default model updated",
        "autoMode": auto_mode,
        "providerKey": provider_key,
        "modelId": model_id,
        "defaultProviderKey": provider_key,
        "defaultModelId": model_id
    })))
}

// ---------------------------------------------------------------------------
// Agents (`/api/agents`)
// ---------------------------------------------------------------------------

const ALLOWED_TOOL_PERMS: &[&str] = &[
    "attachmentReader",
    "webSearch",
    "projectContext",
    "workspaceMetrics",
    "specialistDelegation",
];

fn validate_tool_permissions_obj(tp: &Value) -> Result<(), ApiError> {
    if let Some(obj) = tp.as_object() {
        for (k, v) in obj {
            if !ALLOWED_TOOL_PERMS.contains(&k.as_str()) {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    format!("Unknown toolPermissions key: '{k}'"),
                ));
            }
            if !v.is_boolean() {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    format!("toolPermissions.{k} must be a boolean"),
                ));
            }
        }
    }
    Ok(())
}

pub async fn list_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let exp_mode = q.get("experienceMode").map(|s| s.trim());
    let mut agents = state
        .db
        .backend
        .find(
            "AgentConfiguration",
            json!({ "organizationId": ctx.organization_id, "enabled": true }),
            QueryOptions::default(),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    if let Some(mode) = exp_mode.filter(|s| !s.is_empty()) {
        agents.retain(|a| {
            let scope = a["experienceScope"].as_str().unwrap_or("both");
            scope == "both" || scope == "shared" || scope == mode
        });
    }
    Ok(Json(json!({ "agents": with_id_aliases(agents) })))
}

pub async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;

    if let Some(tp) = body.get("toolPermissions") {
        validate_tool_permissions_obj(tp)?;
    }
    if (body["specialistDelegation"].as_bool() == Some(true)
        || body["toolPermissions"]["specialistDelegation"].as_bool() == Some(true))
        && !ctx.is_platform_admin
    {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Only platform administrators may enable specialistDelegation.",
        ));
    }

    let org_settings = state
        .db
        .backend
        .find_one("OrganizationSettings", json!({ "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    if let Some(settings) = org_settings {
        if settings["allowCustomAgents"].as_bool() == Some(false) && ctx.membership_role != "owner" {
            return Err(api_err(
                StatusCode::FORBIDDEN,
                "Custom agents are disabled by organization policy.",
            ));
        }
    }

    let name = body["name"].as_str().unwrap_or("").trim().to_string();
    let sys = body["systemInstructions"].as_str().unwrap_or("").trim().to_string();
    if name.is_empty() || sys.is_empty() {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "Agent name and systemInstructions required",
        ));
    }
    if let Some(obj) = body.as_object_mut() {
        obj.insert("organizationId".into(), json!(ctx.organization_id));
        obj.insert("ownerUserId".into(), json!(ctx.user_id));
        obj.insert("isBuiltIn".into(), json!(false));
        obj.insert("isEditable".into(), json!(true));
        obj.insert("enabled".into(), json!(true));
        obj.entry("slug").or_insert_with(|| {
            json!(format!(
                "custom-{}-{}",
                name.to_lowercase().replace(|c: char| !c.is_ascii_alphanumeric(), "-"),
                &uuid::Uuid::new_v4().simple().to_string()[..6]
            ))
        });
    }
    let created = state
        .db
        .backend
        .create("AgentConfiguration", body)
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    let aid = created["_id"].as_str().unwrap_or("");
    write_audit_log(&state, &ctx, "agent.created", "agent", aid, json!({ "name": name })).await;
    Ok((StatusCode::CREATED, Json(json!({ "agent": with_id_alias(created) }))))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUpdateDto {
    pub name: Option<String>,
    pub description: Option<String>,
    pub system_instructions: Option<String>,
    pub provider_key: Option<String>,
    pub model_id: Option<String>,
    pub model_selection_mode: Option<String>,
    pub context_settings: Option<Value>,
    pub execution_config: Option<Value>,
    pub tool_permissions: Option<Value>,
    pub fallback_models: Option<Vec<Value>>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub enabled: Option<bool>,
    pub specialist_delegation: Option<bool>,
    pub is_built_in: Option<bool>,
    pub icon: Option<String>,
    pub color: Option<String>,
}

pub async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(dto): Json<AgentUpdateDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;

    if let Some(tp) = &dto.tool_permissions {
        validate_tool_permissions_obj(tp)?;
    }
    let delegates_enabled = dto.specialist_delegation == Some(true)
        || dto.tool_permissions.as_ref().and_then(|tp| tp["specialistDelegation"].as_bool()) == Some(true);
    if delegates_enabled && !ctx.is_platform_admin {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Only platform administrators may enable specialistDelegation.",
        ));
    }

    let existing = state
        .db
        .backend
        .find_one("AgentConfiguration", json!({ "_id": id, "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Agent not found"))?;

    let is_org_admin = matches!(ctx.membership_role.as_str(), "owner" | "admin");
    if existing["isBuiltIn"].as_bool() == Some(true) {
        if !is_org_admin {
            return Err(api_err(StatusCode::FORBIDDEN, "Organization admin privileges required to configure built-in agents."));
        }
        if dto.tool_permissions.is_some() || dto.system_instructions.is_some() || dto.is_built_in.is_some() {
            return Err(api_err(StatusCode::BAD_REQUEST, "Built-in agent instructions, permissions, and built-in status cannot be altered."));
        }
        let mut patch = Map::new();
        if let Some(v) = dto.provider_key { patch.insert("providerKey".into(), json!(v)); }
        if let Some(v) = dto.model_id { patch.insert("modelId".into(), json!(v)); }
        if let Some(v) = dto.model_selection_mode { patch.insert("modelSelectionMode".into(), json!(v)); }
        if let Some(v) = dto.enabled { patch.insert("enabled".into(), json!(v)); }
        let updated = state
            .db
            .backend
            .update_one("AgentConfiguration", json!({ "_id": id, "organizationId": ctx.organization_id }), Value::Object(patch))
            .await
            .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
            .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Agent not found"))?;
        write_audit_log(&state, &ctx, "agent.updated", "agent", &id, json!({ "builtIn": true })).await;
        return Ok(Json(json!({ "agent": with_id_alias(updated) })));
    }

    let is_owner = existing["ownerUserId"].as_str() == Some(ctx.user_id.as_str());
    if !is_owner && !is_org_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "You do not have permission to modify this agent."));
    }
    let mut patch = Map::new();
    if let Some(v) = dto.name { patch.insert("name".into(), json!(v)); }
    if let Some(v) = dto.description { patch.insert("description".into(), json!(v)); }
    if let Some(v) = dto.system_instructions { patch.insert("systemInstructions".into(), json!(v)); }
    if let Some(v) = dto.provider_key { patch.insert("providerKey".into(), json!(v)); }
    if let Some(v) = dto.model_id { patch.insert("modelId".into(), json!(v)); }
    if let Some(v) = dto.model_selection_mode { patch.insert("modelSelectionMode".into(), json!(v)); }
    if let Some(v) = dto.context_settings { patch.insert("contextSettings".into(), v); }
    if let Some(v) = dto.execution_config { patch.insert("executionConfig".into(), v); }
    if let Some(v) = dto.tool_permissions { patch.insert("toolPermissions".into(), v); }
    if let Some(v) = dto.fallback_models { patch.insert("fallbackModels".into(), json!(v)); }
    if let Some(v) = dto.temperature { patch.insert("temperature".into(), json!(v)); }
    if let Some(v) = dto.max_tokens { patch.insert("maxTokens".into(), json!(v)); }
    if let Some(v) = dto.enabled { patch.insert("enabled".into(), json!(v)); }
    if let Some(v) = dto.specialist_delegation { patch.insert("specialistDelegation".into(), json!(v)); }
    if let Some(v) = dto.icon { patch.insert("icon".into(), json!(v)); }
    if let Some(v) = dto.color { patch.insert("color".into(), json!(v)); }

    let updated = state
        .db
        .backend
        .update_one(
            "AgentConfiguration",
            json!({ "_id": id, "organizationId": ctx.organization_id }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Agent not found"))?;
    write_audit_log(&state, &ctx, "agent.updated", "agent", &id, json!({})).await;
    Ok(Json(json!({ "agent": with_id_alias(updated) })))
}

pub async fn delete_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let existing = state
        .db
        .backend
        .find_one("AgentConfiguration", json!({ "_id": id, "organizationId": ctx.organization_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Agent not found"))?;
    if existing["isBuiltIn"].as_bool() == Some(true) {
        return Err(api_err(StatusCode::BAD_REQUEST, "Built-in Zytherion agents cannot be deleted."));
    }
    let is_owner = existing["ownerUserId"].as_str() == Some(ctx.user_id.as_str());
    let is_org_admin = matches!(ctx.membership_role.as_str(), "owner" | "admin");
    if !is_owner && !is_org_admin {
        return Err(api_err(StatusCode::FORBIDDEN, "You do not have permission to delete this agent."));
    }
    state
        .db
        .backend
        .delete_one(
            "AgentConfiguration",
            json!({ "_id": id, "organizationId": ctx.organization_id }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    write_audit_log(&state, &ctx, "agent.deleted", "agent", &id, json!({})).await;
    Ok(Json(json!({ "message": "Agent deleted." })))
}

// ---------------------------------------------------------------------------
// Conversations & Attachments (`/api/conversations`)
// ---------------------------------------------------------------------------

pub async fn list_conversations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let show_archived = q.get("archived").map(|v| v == "true").unwrap_or(false);
    let exp_mode = q.get("experienceMode").map(|s| s.trim()).filter(|s| !s.is_empty());
    let proj_id = q.get("projectId").map(|s| s.trim()).filter(|s| !s.is_empty());
    let search_q = q.get("q").map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());

    let mut convs = state
        .db
        .backend
        .find(
            "Conversation",
            json!({
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id,
                "archived": if show_archived { json!(true) } else { json!({ "$ne": true }) }
            }),
            QueryOptions {
                sort: Some(("lastMessageAt".into(), -1)),
                limit: Some(200),
            },
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    if let Some(m) = exp_mode {
        convs.retain(|c| c["experienceMode"].as_str() == Some(m));
    }
    if let Some(p) = proj_id {
        convs.retain(|c| c["projectId"].as_str() == Some(p));
    }
    if let Some(sq) = search_q {
        let mut matched = Vec::new();
        for c in convs {
            if c["title"].as_str().unwrap_or("").to_lowercase().contains(&sq) {
                matched.push(c);
                continue;
            }
            if let Some(cid) = c["_id"].as_str() {
                let msgs = state
                    .db
                    .backend
                    .find("Message", json!({ "conversationId": cid, "organizationId": ctx.organization_id }), QueryOptions::default())
                    .await
                    .unwrap_or_default();
                if msgs.iter().any(|m| m["content"].as_str().unwrap_or("").to_lowercase().contains(&sq)) {
                    matched.push(c);
                }
            }
        }
        convs = matched;
    }

    convs.sort_by(|a, b| {
        let pa = a["pinned"].as_bool() == Some(true);
        let pb = b["pinned"].as_bool() == Some(true);
        match (pa, pb) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => {
                let la = a["lastMessageAt"].as_str().unwrap_or("");
                let lb = b["lastMessageAt"].as_str().unwrap_or("");
                lb.cmp(la)
            }
        }
    });

    Ok(Json(json!({ "conversations": with_id_aliases(convs) })))
}

pub async fn create_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let conv = state
        .db
        .backend
        .create(
            "Conversation",
            json!({
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id,
                "title": body["title"].as_str().unwrap_or("New Conversation"),
                "experienceMode": body["experienceMode"].as_str().unwrap_or("personal"),
                "projectId": body["projectId"],
                "selectedProviderKey": body["selectedProviderKey"],
                "selectedModelId": body["selectedModelId"],
                "modelSelectionMode": body["modelSelectionMode"].as_str().unwrap_or("auto"),
                "selectedAgentId": body["selectedAgentId"],
                "contextSettings": body["contextSettings"].is_object().then(|| body["contextSettings"].clone()).unwrap_or_else(|| json!({})),
                "pinned": false,
                "archived": false,
                "messageCount": 0,
                "lastMessageAt": Utc::now().to_rfc3339()
            }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    Ok((StatusCode::CREATED, Json(json!({ "conversation": with_id_alias(conv) }))))
}

pub async fn get_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let conv = state
        .db
        .backend
        .find_one(
            "Conversation",
            json!({ "_id": id, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Conversation not found"))?;
    let mut messages = state
        .db
        .backend
        .find(
            "Message",
            json!({ "conversationId": id, "organizationId": ctx.organization_id }),
            QueryOptions {
                sort: Some(("createdAt".into(), 1)),
                limit: None,
            },
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    if messages.is_empty() {
        if let Some(embedded) = conv["messages"].as_array() {
            messages = embedded.clone();
        }
    }
    let atts = state
        .db
        .backend
        .find("FileAttachment", json!({ "conversationId": id, "organizationId": ctx.organization_id }), QueryOptions::default())
        .await
        .unwrap_or_default();
    let sanitized_atts: Vec<Value> = atts
        .into_iter()
        .map(|mut a| {
            if let Some(obj) = a.as_object_mut() {
                let has_txt = obj.get("extractedText").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty());
                obj.insert("hasExtractedText".into(), json!(has_txt));
                obj.remove("extractedText");
                obj.remove("imageDataUrl");
            }
            with_id_alias(a)
        })
        .collect();
    Ok(Json(json!({
        "conversation": with_id_alias(conv),
        "messages": with_id_aliases(messages),
        "attachments": sanitized_atts
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationPatchDto {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub project_id: Option<Value>,
    pub selected_provider_key: Option<String>,
    pub selected_model_id: Option<String>,
    pub model_selection_mode: Option<String>,
    pub selected_agent_id: Option<String>,
    pub context_settings: Option<Value>,
}

pub async fn patch_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(dto): Json<ConversationPatchDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let existing = state
        .db
        .backend
        .find_one(
            "Conversation",
            json!({ "_id": id, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Conversation not found"))?;

    let mut patch = Map::new();
    if let Some(v) = dto.title { patch.insert("title".into(), json!(v)); }
    if let Some(v) = dto.pinned { patch.insert("pinned".into(), json!(v)); }
    if let Some(v) = dto.archived { patch.insert("archived".into(), json!(v)); }
    if let Some(v) = dto.project_id { patch.insert("projectId".into(), v); }
    if let Some(v) = dto.selected_provider_key { patch.insert("selectedProviderKey".into(), json!(v)); }
    if let Some(v) = dto.selected_model_id { patch.insert("selectedModelId".into(), json!(v)); }
    if let Some(v) = dto.model_selection_mode { patch.insert("modelSelectionMode".into(), json!(v)); }
    if let Some(v) = dto.selected_agent_id { patch.insert("selectedAgentId".into(), json!(v)); }
    if let Some(incoming_cs) = dto.context_settings {
        if let Some(inc_obj) = incoming_cs.as_object() {
            let mut merged = existing["contextSettings"].as_object().cloned().unwrap_or_default();
            for (k, v) in inc_obj {
                merged.insert(k.clone(), v.clone());
            }
            patch.insert("contextSettings".into(), Value::Object(merged));
        }
    }

    let updated = state
        .db
        .backend
        .update_one(
            "Conversation",
            json!({ "_id": id, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Conversation not found"))?;
    Ok(Json(json!({ "conversation": with_id_alias(updated) })))
}

pub async fn delete_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let deleted = state
        .db
        .backend
        .delete_one(
            "Conversation",
            json!({ "_id": id, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    if deleted == 0 {
        return Err(api_err(StatusCode::NOT_FOUND, "Conversation not found"));
    }
    let _ = state
        .db
        .backend
        .delete_many("Message", json!({ "conversationId": id, "organizationId": ctx.organization_id }))
        .await;
    let _ = state
        .db
        .backend
        .delete_many("FileAttachment", json!({ "conversationId": id, "organizationId": ctx.organization_id }))
        .await;
    Ok(Json(json!({ "message": "Conversation deleted." })))
}

pub async fn upload_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conv_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let conv = state
        .db
        .backend
        .find_one(
            "Conversation",
            json!({ "_id": conv_id, "organizationId": ctx.organization_id, "userId": ctx.user_id }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Conversation not found."))?;
    let raw_filename = body["filename"].as_str().unwrap_or("").trim();
    if raw_filename.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Filename is required."));
    }
    let filename = sanitize_filename(raw_filename);
    let mime = body["mimeType"].as_str().unwrap_or("text/plain");

    let (size_bytes, kind, extracted_text, image_data_url) = if mime.starts_with("image/") {
        let b64 = body["contentBase64"].as_str().unwrap_or("");
        let (bytes, data_url) = validate_image_upload(&filename, mime, b64)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?;
        (bytes.len(), "image", String::new(), Some(data_url))
    } else {
        let (text, size) = validate_text_upload(
            &filename,
            mime,
            body["textContent"].as_str(),
            body["contentBase64"].as_str(),
        )
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, e.to_string()))?;
        (size, "text", text, None)
    };

    let has_extracted = !extracted_text.is_empty();
    let mut doc = state
        .db
        .backend
        .create(
            "FileAttachment",
            json!({
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id,
                "conversationId": conv_id,
                "projectId": conv["projectId"],
                "filename": filename,
                "mimeType": mime,
                "sizeBytes": size_bytes,
                "kind": kind,
                "extractedText": extracted_text,
                "imageDataUrl": image_data_url
            }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    if let Some(obj) = doc.as_object_mut() {
        obj.insert("hasExtractedText".into(), json!(has_extracted));
        obj.remove("extractedText");
        obj.remove("imageDataUrl");
    }

    Ok((StatusCode::CREATED, Json(json!({ "attachment": with_id_alias(doc) }))))
}

pub async fn edit_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conv_id, msg_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    require_not_viewer(&ctx)?;
    let content = body["content"].as_str().unwrap_or("").trim();
    if content.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Updated message content required"));
    }
    let existing = state
        .db
        .backend
        .find_one(
            "Message",
            json!({
                "_id": msg_id,
                "conversationId": conv_id,
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id
            }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Message not found"))?;
    if existing["role"].as_str() != Some("user") {
        return Err(api_err(StatusCode::BAD_REQUEST, "Only user messages can be edited."));
    }

    let updated = state
        .db
        .backend
        .update_one(
            "Message",
            json!({
                "_id": msg_id,
                "conversationId": conv_id,
                "organizationId": ctx.organization_id,
                "userId": ctx.user_id
            }),
            json!({ "content": content, "editedAt": Utc::now().to_rfc3339() }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Message not found"))?;

    // Delete all messages in this conversation created after this message
    let all_msgs = state
        .db
        .backend
        .find(
            "Message",
            json!({ "conversationId": conv_id, "organizationId": ctx.organization_id }),
            QueryOptions { sort: Some(("createdAt".into(), 1)), limit: None },
        )
        .await
        .unwrap_or_default();
    let mut found_self = false;
    let mut kept_count = 0usize;
    for m in all_msgs {
        let mid = m["_id"].as_str().unwrap_or("");
        if mid == msg_id {
            found_self = true;
            kept_count += 1;
            continue;
        }
        if found_self {
            let _ = state
                .db
                .backend
                .delete_one("Message", json!({ "_id": mid, "organizationId": ctx.organization_id }))
                .await;
        } else {
            kept_count += 1;
        }
    }
    let _ = state
        .db
        .backend
        .update_one(
            "Conversation",
            json!({ "_id": conv_id, "organizationId": ctx.organization_id }),
            json!({ "messageCount": kept_count }),
        )
        .await;

    Ok(Json(json!({ "message": with_id_alias(updated), "truncatedSubsequent": true })))
}
