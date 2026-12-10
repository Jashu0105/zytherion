#![forbid(unsafe_code)]

use serde_json::{json, Value};
use zytherion_agent::default_zytherion_agents;
use zytherion_llm::default_model_catalog;
use zytherion_security::{encrypt_secret, is_platform_admin_user, normalize_email, RuntimeConfig};

use crate::{Database, DbError};

pub fn default_provider_specs() -> Vec<(&'static str, &'static str, &'static str, &'static str, bool, bool, bool)> {
    vec![
        (
            "openrouter",
            "OpenRouter",
            "openrouter",
            "https://openrouter.ai/api/v1",
            true,
            true,
            true,
        ),
        (
            "openai",
            "OpenAI",
            "openai",
            "https://api.openai.com/v1",
            true,
            true,
            true,
        ),
        (
            "anthropic",
            "Anthropic",
            "anthropic",
            "https://api.anthropic.com/v1",
            true,
            true,
            true,
        ),
        (
            "gemini",
            "Google Gemini",
            "gemini",
            "https://generativelanguage.googleapis.com/v1beta",
            true,
            true,
            true,
        ),
        (
            "compatible",
            "Custom OpenAI-Compatible",
            "compatible",
            "http://localhost:11434/v1",
            true,
            false,
            false,
        ),
    ]
}

/// Ensures organization settings, default providers, budget-safe model catalog,
/// and 8 Zytherion agents exist without clobbering user edits.
pub async fn ensure_org_seed_resources(
    db: &Database,
    organization_id: &str,
    owner_user_id: &str,
    cfg: &RuntimeConfig,
) -> Result<(), DbError> {
    if db
        .backend
        .find_one("OrganizationSettings", json!({ "organizationId": organization_id }))
        .await?
        .is_none()
    {
        db.backend
            .create(
                "OrganizationSettings",
                json!({
                    "organizationId": organization_id,
                    "defaultExperienceMode": "personal",
                    "defaultProviderKey": "openrouter",
                    "defaultModelId": "openai/gpt-4o-mini",
                    "fallbackEnabled": true,
                    "fallbackChain": [
                        { "providerKey": "openrouter", "modelId": "openrouter/free" },
                        { "providerKey": "openrouter", "modelId": "google/gemma-4-31b-it:free" }
                    ],
                    "allowCustomAgents": true,
                    "allowExternalWebSearch": true,
                    "retentionDays": 90,
                    "collaborationEnabled": false
                }),
            )
            .await?;
    }

    for (key, name, adapter, base_url, tools, vision, reasoning) in default_provider_specs() {
        let existing = db
            .backend
            .find_one(
                "AIProvider",
                json!({ "organizationId": organization_id, "providerKey": key }),
            )
            .await?;
        if existing.is_none() {
            let mut enc_key: Option<String> = None;
            let mut status = "missing_credentials";
            if key == "openrouter" {
                if let Some(raw_or) = cfg.openrouter_api_key.as_deref() {
                    if let Ok(enc) = encrypt_secret(raw_or, &cfg.credential_encryption_key) {
                        enc_key = Some(enc);
                        status = "configured";
                    }
                }
            }
            db.backend
                .create(
                    "AIProvider",
                    json!({
                        "organizationId": organization_id,
                        "providerKey": key,
                        "displayName": name,
                        "adapterType": adapter,
                        "baseUrl": base_url,
                        "encryptedApiKey": enc_key,
                        "enabled": true,
                        "status": status,
                        "supports": {
                            "streaming": true,
                            "tools": tools,
                            "vision": vision,
                            "reasoning": reasoning,
                            "customEndpoint": key == "compatible"
                        }
                    }),
                )
                .await?;
        }
    }

    for m in default_model_catalog() {
        if db
            .backend
            .find_one(
                "AIModel",
                json!({
                    "organizationId": organization_id,
                    "providerKey": m.provider_key,
                    "modelIdentifier": m.model_identifier
                }),
            )
            .await?
            .is_none()
        {
            db.backend
                .create(
                    "AIModel",
                    json!({
                        "organizationId": organization_id,
                        "providerKey": m.provider_key,
                        "modelIdentifier": m.model_identifier,
                        "displayName": m.display_name,
                        "description": m.description,
                        "categories": m.categories,
                        "capabilities": m.capabilities,
                        "contextWindow": m.context_window,
                        "maxOutputTokens": m.max_output_tokens,
                        "pricing": m.pricing,
                        "availabilityStatus": "available",
                        "isDefault": m.is_default,
                        "enabled": true,
                        "sortOrder": m.sort_order
                    }),
                )
                .await?;
        }
    }

    for spec in default_zytherion_agents() {
        if db
            .backend
            .find_one(
                "AgentConfiguration",
                json!({ "organizationId": organization_id, "slug": spec.slug }),
            )
            .await?
            .is_none()
        {
            let mut val = serde_json::to_value(&spec).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("organizationId".into(), json!(organization_id));
                obj.insert("ownerUserId".into(), json!(owner_user_id));
                obj.insert("enabled".into(), json!(true));
                obj.insert(
                    "contextSettings".into(),
                    json!({
                        "maxHistoryMessages": spec.max_history_messages,
                        "temperature": spec.temperature,
                        "maxTokens": spec.max_tokens,
                        "includeProjectContext": spec.include_project_context
                    }),
                );
                obj.insert(
                    "executionConfig".into(),
                    json!({
                        "allowTools": spec.allow_tools,
                        "maxToolSteps": spec.max_tool_steps,
                        "showTaskPlan": spec.show_task_plan
                    }),
                );
            }
            db.backend.create("AgentConfiguration", val).await?;
        }
    }

    Ok(())
}

/// Provisions or resolves a user's default organization, membership, preferences, and seed resources.
pub async fn provision_user_workspace(
    db: &Database,
    user: &Value,
    cfg: &RuntimeConfig,
) -> Result<String, DbError> {
    let user_id = user
        .get("_id")
        .and_then(|v| v.as_str())
        .ok_or(DbError::NotConnected)?;
    let email = user
        .get("email")
        .and_then(|v| v.as_str())
        .map(normalize_email)
        .unwrap_or_default();

    let memberships = db
        .backend
        .find(
            "OrganizationMembership",
            json!({ "userId": user_id, "status": "active" }),
            Default::default(),
        )
        .await?;

    let org_id = if let Some(first) = memberships.first() {
        first
            .get("organizationId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    } else {
        let is_founder = is_platform_admin_user(user_id, &email, "owner", cfg);
        let oid = if is_founder {
            if let Some(existing_org) = db
                .backend
                .find_one("Organization", json!({ "slug": "zytherion-technologies" }))
                .await?
            {
                let id_str = existing_org["_id"].as_str().unwrap_or_default().to_string();
                if existing_org["ownerUserId"].as_str().unwrap_or_default().is_empty() {
                    let _ = db
                        .backend
                        .update_one("Organization", json!({ "_id": id_str }), json!({ "ownerUserId": user_id }))
                        .await;
                }
                id_str
            } else {
                let org = db
                    .backend
                    .create(
                        "Organization",
                        json!({
                            "name": "Zytherion Technologies",
                            "slug": "zytherion-technologies",
                            "tagline": "Intelligence. Without Limits.",
                            "type": "company",
                            "ownerUserId": user_id,
                            "plan": "enterprise",
                            "status": "active"
                        }),
                    )
                    .await?;
                let id_str = org["_id"].as_str().unwrap_or_default().to_string();
                let _ = db
                    .backend
                    .create(
                        "AuditLog",
                        json!({
                            "organizationId": id_str,
                            "actorUserId": user_id,
                            "action": "organization.initialized",
                            "targetType": "organization",
                            "targetId": id_str,
                            "metadata": { "slug": "zytherion-technologies" }
                        }),
                    )
                    .await;
                id_str
            }
        } else {
            let slug = format!(
                "ws-{}",
                user_id.chars().take(10).collect::<String>()
            );
            let org = db
                .backend
                .create(
                    "Organization",
                    json!({
                        "name": format!("{} Workspace", email.split('@').next().unwrap_or("Zytherion")),
                        "slug": slug,
                        "tagline": "Intelligence. Without Limits.",
                        "type": "personal_developer",
                        "ownerUserId": user_id,
                        "plan": "developer_founder",
                        "status": "active"
                    }),
                )
                .await?;
            org["_id"].as_str().unwrap_or_default().to_string()
        };
        db.backend
            .create(
                "OrganizationMembership",
                json!({
                    "organizationId": oid,
                    "userId": user_id,
                    "role": "owner",
                    "status": "active"
                }),
            )
            .await?;
        let _ = db
            .backend
            .update_one("User", json!({ "_id": user_id }), json!({ "defaultOrganizationId": oid }))
            .await;
        if is_founder {
            let existing_projects = db
                .backend
                .find("Project", json!({ "organizationId": oid }), Default::default())
                .await?;
            if existing_projects.is_empty() {
                let _ = db.backend.create("Project", json!({
                    "organizationId": oid,
                    "ownerUserId": user_id,
                    "name": "Personal Research & Scratchpad",
                    "description": "Default personal workspace for research and quick drafts.",
                    "experienceMode": "personal",
                    "color": "#3478F6",
                    "archived": false
                })).await;
                let _ = db.backend.create("Project", json!({
                    "organizationId": oid,
                    "ownerUserId": user_id,
                    "name": "Zytherion Platform Core",
                    "description": "Core platform architecture and product engineering.",
                    "experienceMode": "business",
                    "color": "#8B5CF6",
                    "archived": false
                })).await;
            }
        }
        oid
    };

    if db
        .backend
        .find_one("UserPreferences", json!({ "userId": user_id }))
        .await?
        .is_none()
    {
        db.backend
            .create(
                "UserPreferences",
                json!({
                    "userId": user_id,
                    "organizationId": org_id,
                    "experienceMode": "personal",
                    "theme": "dark",
                    "language": "en",
                    "notifications": true,
                    "autoDeleteChat": false,
                    "autoDeleteAfterDays": 30,
                    "enableExport": true,
                    "autoModelSelection": true,
                    "fallbackEnabled": true,
                    "allowCrossConversationMemory": false,
                    "defaultProviderKey": "openrouter",
                    "defaultModelId": "openai/gpt-4o-mini",
                    "savedPrompts": [
                        {
                            "id": "prompt_arch_review",
                            "title": "Architecture Review",
                            "content": "Review this system architecture for bottlenecks, security boundaries, and maintainability.",
                            "category": "coding",
                            "experienceMode": "business"
                        },
                        {
                            "id": "prompt_exec_brief",
                            "title": "Executive Brief",
                            "content": "Summarize the key findings, risks, and recommended actions in a concise executive brief.",
                            "category": "writing",
                            "experienceMode": "personal"
                        }
                    ]
                }),
            )
            .await?;
    }

    ensure_org_seed_resources(db, &org_id, user_id, cfg).await?;
    Ok(org_id)
}

/// Non-destructive startup bootstrap for explicit ADMIN_EMAIL / ADMIN_USER_ID (never guesses users[0]).
pub async fn bootstrap_zytherion_organization(db: &Database, cfg: &RuntimeConfig) -> Result<(), DbError> {
    let mut owner_doc = None;
    if let Some(uid) = cfg.admin_user_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        owner_doc = db.backend.find_by_id("User", uid).await?;
    }
    if owner_doc.is_none() {
        if let Some(email) = cfg.admin_email.as_deref().map(normalize_email).filter(|s| !s.is_empty()) {
            owner_doc = db.backend.find_one("User", json!({ "email": email })).await?;
        }
    }
    if let Some(user) = owner_doc {
        let _ = provision_user_workspace(db, &user, cfg).await?;
    }
    Ok(())
}
