#![forbid(unsafe_code)]

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{Duration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;
use zytherion_db::bootstrap::provision_user_workspace;
use zytherion_security::{
    generate_access_token, generate_email_verification_token, generate_refresh_token,
    hash_password, hash_token, normalize_email, timing_safe_token_match, validate_password_strength,
    verify_email_token_claims, verify_password, verify_refresh_token,
};

use crate::middleware::{api_err, authenticate_jwt, extract_client_ip, resolve_auth_org, ApiError};
use crate::state::AppState;

const FORGOT_PASSWORD_ACK: &str =
    "If an account exists for that email, a password reset link has been sent.";

pub async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    state
        .auth_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let raw_email = body["email"].as_str().unwrap_or("");
    let email = normalize_email(raw_email);
    if !email.contains('@') || !email.contains('.') {
        return Err(api_err(StatusCode::BAD_REQUEST, "Invalid email format"));
    }
    let password = body["password"].as_str().unwrap_or("");
    if let Err(e) = validate_password_strength(password) {
        return Err(api_err(StatusCode::BAD_REQUEST, e.to_string()));
    }

    if state
        .db
        .backend
        .find_one("User", json!({ "email": email }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .is_some()
    {
        return Err(api_err(
            StatusCode::CONFLICT,
            "Email already registered. Please login.",
        ));
    }

    let hashed_pw = hash_password(password)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let name = body["name"]
        .as_str()
        .map(|s| s.trim().chars().take(80).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| email.split('@').next().unwrap_or("User").to_string());

    let ver_tok = generate_email_verification_token(&email, &state.config.jwt_secret)
        .unwrap_or_else(|_| Uuid::new_v4().to_string());

    let new_user = state
        .db
        .backend
        .create(
            "User",
            json!({
                "email": email,
                "name": name,
                "password": hashed_pw,
                "verified": false,
                "verificationToken": ver_tok,
                "verificationTokenExpiry": (Utc::now() + Duration::hours(24)).to_rfc3339()
            }),
        )
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let _ = provision_user_workspace(&state.db, &new_user, &state.config)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "message": "Account created successfully! You can sign in right away.",
            "requiresEmailVerification": false,
            "email": email
        })),
    ))
}

pub async fn verify_email_token(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let raw_email = verify_email_token_claims(&token, &state.config.jwt_secret)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "Invalid or expired verification link."))?;
    let email = normalize_email(&raw_email);
    let user = state
        .db
        .backend
        .find_one("User", json!({ "email": email }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "User not found."))?;
    if user["verified"].as_bool() == Some(true) {
        return Err(api_err(StatusCode::BAD_REQUEST, "Email is already verified."));
    }
    state
        .db
        .backend
        .update_one(
            "User",
            json!({ "_id": user["_id"] }),
            json!({ "verified": true, "verificationToken": null, "verificationTokenExpiry": null }),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    Ok(Json(json!({ "message": "Email verified successfully!", "redirectUrl": "/login.html" })))
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    state
        .auth_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let email = normalize_email(body["email"].as_str().unwrap_or(""));
    let password = body["password"].as_str().unwrap_or("");
    if email.is_empty() || password.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Email and password required"));
    }

    let user = state
        .db
        .backend
        .find_one("User", json!({ "email": email }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Invalid email or password"))?;

    let stored_hash = user["password"].as_str().unwrap_or("");
    if !verify_password(password, stored_hash) {
        return Err(api_err(StatusCode::UNAUTHORIZED, "Invalid email or password"));
    }

    let user_id = user["_id"].as_str().unwrap_or_default().to_string();
    let org_id = provision_user_workspace(&state.db, &user, &state.config)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let access = generate_access_token(&user_id, &email, Some(&org_id), &state.config.jwt_secret)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let refresh = generate_refresh_token(&user_id, &state.config.refresh_token_secret)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let refresh_hash = hash_token(&refresh);

    state
        .db
        .backend
        .update_one(
            "User",
            json!({ "_id": user_id }),
            json!({
                "refreshToken": refresh_hash,
                "lastLogin": Utc::now().to_rfc3339(),
                "defaultOrganizationId": org_id
            }),
        )
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let org = state
        .db
        .backend
        .find_by_id("Organization", &org_id)
        .await
        .ok()
        .flatten();
    let membership = state
        .db
        .backend
        .find_one(
            "OrganizationMembership",
            json!({ "organizationId": org_id, "userId": user_id }),
        )
        .await
        .ok()
        .flatten();

    Ok(Json(json!({
        "message": "Login successful!",
        "accessToken": access,
        "refreshToken": refresh,
        "expiresIn": 14400,
        "user": {
            "id": user_id,
            "email": email,
            "name": user["name"].as_str().unwrap_or("User"),
            "verified": user["verified"].as_bool().unwrap_or(false),
            "organizationId": org_id,
            "organizationName": org.as_ref().and_then(|o| o["name"].as_str()).unwrap_or("Zytherion Technologies"),
            "role": membership.as_ref().and_then(|m| m["role"].as_str()).unwrap_or("owner")
        }
    })))
}

pub async fn refresh_token(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let raw = body["refreshToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Refresh token required"))?;

    let claims = verify_refresh_token(raw, &state.config.refresh_token_secret)
        .map_err(|_| api_err(StatusCode::UNAUTHORIZED, "Refresh token invalid or expired. Please login again."))?;
    let user = state
        .db
        .backend
        .find_by_id("User", &claims.id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Invalid refresh token"))?;

    let stored = user["refreshToken"]
        .as_str()
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Invalid refresh token"))?;
    let incoming_hash = hash_token(raw);
    let matches_hashed = timing_safe_token_match(stored, &incoming_hash);
    let is_hex64 = stored.len() == 64 && stored.chars().all(|c| c.is_ascii_hexdigit());
    let matches_legacy = !is_hex64 && timing_safe_token_match(stored, raw);

    if !matches_hashed && !matches_legacy {
        return Err(api_err(StatusCode::UNAUTHORIZED, "Invalid refresh token"));
    }

    let org_id = provision_user_workspace(&state.db, &user, &state.config)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let user_id = user["_id"].as_str().unwrap_or_default();
    let email = user["email"].as_str().unwrap_or_default();

    let new_access = generate_access_token(user_id, email, Some(&org_id), &state.config.jwt_secret)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rotated = generate_refresh_token(user_id, &state.config.refresh_token_secret)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    state
        .db
        .backend
        .update_one(
            "User",
            json!({ "_id": user_id }),
            json!({ "refreshToken": hash_token(&rotated) }),
        )
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    Ok(Json(json!({
        "message": "Token refreshed",
        "accessToken": new_access,
        "refreshToken": rotated,
        "expiresIn": 14400
    })))
}

pub async fn forgot_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    state
        .auth_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let email = normalize_email(body["email"].as_str().unwrap_or(""));
    if email.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Email is required"));
    }
    if let Ok(Some(user)) = state.db.backend.find_one("User", json!({ "email": email })).await {
        let raw_token = Uuid::new_v4().simple().to_string();
        let hash = hash_token(&raw_token);
        let exp = (Utc::now() + Duration::hours(1)).to_rfc3339();
        let _ = state
            .db
            .backend
            .update_one(
                "User",
                json!({ "_id": user["_id"] }),
                json!({ "resetToken": hash, "resetTokenExpiry": exp }),
            )
            .await;
        if let Some(resend_key) = state.config.resend_api_key.as_deref().filter(|k| !k.is_empty()) {
            if state.config.node_env != "test" {
                let reset_url = format!("{}/reset-password.html?token={raw_token}", state.config.frontend_url.trim_end_matches('/'));
                let to_email = email.clone();
                let key = resend_key.to_string();
                tokio::spawn(async move {
                    let _ = reqwest::Client::new()
                        .post("https://api.resend.com/emails")
                        .bearer_auth(key)
                        .json(&json!({
                            "from": "Zytherion AI <no-reply@zytherion.ai>",
                            "to": [to_email],
                            "subject": "Reset your Zytherion AI password",
                            "html": format!("<p>Reset your password <a href=\"{reset_url}\">here</a>. This link expires in 1 hour.</p>")
                        }))
                        .send()
                        .await;
                });
            }
        }
    } else {
        let _ = hash_token("timing-balance-token");
    }
    Ok(Json(json!({ "message": FORGOT_PASSWORD_ACK })))
}

pub async fn reset_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    state
        .auth_limiter
        .check(&extract_client_ip(&headers), &state.config.node_env)?;
    let token = body["token"].as_str().unwrap_or("");
    let password = body["password"].as_str().unwrap_or("");
    if token.is_empty() || password.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Token and password required"));
    }
    if let Err(e) = validate_password_strength(password) {
        return Err(api_err(StatusCode::BAD_REQUEST, e.to_string()));
    }
    let tok_hash = hash_token(token);
    let now_iso = Utc::now().to_rfc3339();
    let user = state
        .db
        .backend
        .find_one(
            "User",
            json!({ "resetToken": tok_hash, "resetTokenExpiry": { "$gt": now_iso } }),
        )
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::BAD_REQUEST, "Invalid or expired reset token"))?;

    let hashed = hash_password(password)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    state
        .db
        .backend
        .update_one(
            "User",
            json!({ "_id": user["_id"] }),
            json!({
                "password": hashed,
                "resetToken": null,
                "resetTokenExpiry": null,
                "refreshToken": null
            }),
        )
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    Ok(Json(json!({ "message": "Password reset successful" })))
}

// ---------------------------------------------------------------------------
// `/api/user/*` endpoints
// ---------------------------------------------------------------------------

pub async fn user_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({}));
    let created_at = ctx.user["createdAt"].as_str().unwrap_or("");
    let account_age = chrono::DateTime::parse_from_rfc3339(created_at)
        .map(|dt| format!("{} days", (Utc::now() - dt.with_timezone(&Utc)).num_days().max(0)))
        .unwrap_or_else(|_| "0 days".to_string());
    Ok(Json(json!({
        "message": "Profile loaded",
        "user": {
            "id": ctx.user_id,
            "email": ctx.user["email"],
            "name": ctx.user["name"],
            "verified": ctx.user["verified"],
            "createdAt": ctx.user["createdAt"],
            "lastLogin": ctx.user["lastLogin"],
            "accountAge": account_age,
            "organizationId": ctx.organization_id,
            "organizationName": ctx.organization["name"],
            "role": ctx.membership_role,
            "isPlatformAdmin": ctx.is_platform_admin
        },
        "organization": {
            "id": ctx.organization_id,
            "name": ctx.organization["name"],
            "slug": ctx.organization["slug"],
            "tagline": ctx.organization["tagline"],
            "type": ctx.organization["type"],
            "role": ctx.membership_role,
            "plan": ctx.organization["plan"]
        },
        "permissions": {
            "isPlatformAdmin": ctx.is_platform_admin,
            "canManageProviders": ctx.is_platform_admin
        },
        "preferences": prefs
    })))
}

pub async fn change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let user_id = authenticate_jwt(&headers, &state)?;
    let current = body["currentPassword"].as_str().unwrap_or("");
    let next_pw = body["newPassword"].as_str().unwrap_or("");
    if current.is_empty() || next_pw.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Both passwords are required"));
    }
    if let Some(confirm) = body["confirmPassword"].as_str() {
        if confirm != next_pw {
            return Err(api_err(StatusCode::BAD_REQUEST, "Passwords do not match"));
        }
    }
    if current == next_pw {
        return Err(api_err(StatusCode::BAD_REQUEST, "New password must differ from current password"));
    }
    if let Err(e) = validate_password_strength(next_pw) {
        return Err(api_err(StatusCode::BAD_REQUEST, e.to_string()));
    }
    let user = state
        .db
        .backend
        .find_by_id("User", &user_id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "User not found"))?;
    if !verify_password(current, user["password"].as_str().unwrap_or("")) {
        return Err(api_err(StatusCode::UNAUTHORIZED, "Current password is incorrect"));
    }
    let hashed = hash_password(next_pw)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    state
        .db
        .backend
        .update_one("User", json!({ "_id": user_id }), json!({ "password": hashed, "refreshToken": null }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "message": "Password changed successfully" })))
}

pub async fn get_user_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "settings": prefs.unwrap_or_else(|| json!({})) })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSettingsUpdateDto {
    pub theme: Option<String>,
    pub language: Option<String>,
    pub experience_mode: Option<String>,
    pub notifications: Option<bool>,
    pub auto_delete_chat: Option<bool>,
    pub auto_delete_after_days: Option<u64>,
    pub enable_export: Option<bool>,
    pub auto_model_selection: Option<bool>,
    pub fallback_enabled: Option<bool>,
    pub default_provider_key: Option<String>,
    pub default_model_id: Option<String>,
    pub allow_cross_conversation_memory: Option<bool>,
}

pub async fn save_user_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(dto): Json<UserSettingsUpdateDto>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let mut patch = serde_json::Map::new();
    if let Some(v) = dto.theme { patch.insert("theme".into(), json!(v)); }
    if let Some(v) = dto.language { patch.insert("language".into(), json!(v)); }
    if let Some(v) = dto.experience_mode { patch.insert("experienceMode".into(), json!(v)); }
    if let Some(v) = dto.notifications { patch.insert("notifications".into(), json!(v)); }
    if let Some(v) = dto.auto_delete_chat { patch.insert("autoDeleteChat".into(), json!(v)); }
    if let Some(days) = dto.auto_delete_after_days {
        if !(7..=365).contains(&days) {
            return Err(api_err(StatusCode::BAD_REQUEST, "autoDeleteAfterDays must be between 7 and 365."));
        }
        patch.insert("autoDeleteAfterDays".into(), json!(days));
    }
    if let Some(v) = dto.enable_export { patch.insert("enableExport".into(), json!(v)); }
    if let Some(v) = dto.auto_model_selection { patch.insert("autoModelSelection".into(), json!(v)); }
    if let Some(v) = dto.fallback_enabled { patch.insert("fallbackEnabled".into(), json!(v)); }
    if let Some(v) = dto.default_provider_key { patch.insert("defaultProviderKey".into(), json!(v)); }
    if let Some(v) = dto.default_model_id { patch.insert("defaultModelId".into(), json!(v)); }
    if let Some(v) = dto.allow_cross_conversation_memory { patch.insert("allowCrossConversationMemory".into(), json!(v)); }
    let updated = state
        .db
        .backend
        .update_one(
            "UserPreferences",
            json!({ "userId": ctx.user_id }),
            Value::Object(patch),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    Ok(Json(json!({ "message": "Settings updated", "settings": updated })))
}

pub async fn get_prompts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .ok()
        .flatten();
    let prompts = prefs
        .and_then(|p| p["savedPrompts"].as_array().cloned())
        .unwrap_or_default();
    Ok(Json(json!({ "prompts": prompts })))
}

pub async fn save_prompt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let title = body["title"].as_str().unwrap_or("").trim();
    let content = body["content"].as_str().unwrap_or("").trim();
    if title.is_empty() || content.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "Title and content required"));
    }
    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({}));
    let mut prompts = prefs["savedPrompts"].as_array().cloned().unwrap_or_default();
    let item = json!({
        "id": format!("prompt_{}", Uuid::new_v4().simple()),
        "title": title,
        "content": content,
        "category": body["category"].as_str().unwrap_or("general"),
        "experienceMode": body["experienceMode"].as_str().unwrap_or("personal"),
        "createdAt": Utc::now().to_rfc3339()
    });
    prompts.insert(0, item.clone());
    state
        .db
        .backend
        .update_one("UserPreferences", json!({ "userId": ctx.user_id }), json!({ "savedPrompts": prompts }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok((StatusCode::CREATED, Json(json!({ "prompt": item, "prompts": prompts }))))
}

pub async fn delete_prompt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(prompt_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_auth_org(&headers, State(state.clone())).await?;
    let prefs = state
        .db
        .backend
        .find_one("UserPreferences", json!({ "userId": ctx.user_id }))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({}));
    let mut prompts = prefs["savedPrompts"].as_array().cloned().unwrap_or_default();
    prompts.retain(|p| p["id"].as_str() != Some(prompt_id.as_str()));
    state
        .db
        .backend
        .update_one("UserPreferences", json!({ "userId": ctx.user_id }), json!({ "savedPrompts": prompts }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "message": "Prompt deleted", "prompts": prompts })))
}

pub async fn logout_all_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let user_id = authenticate_jwt(&headers, &state)?;
    state
        .db
        .backend
        .update_one("User", json!({ "_id": user_id }), json!({ "refreshToken": null }))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "message": "Signed out from all devices." })))
}

pub async fn delete_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    body_opt: Option<Json<Value>>,
) -> Result<Json<Value>, ApiError> {
    let user_id = authenticate_jwt(&headers, &state)?;
    let password = body_opt
        .as_ref()
        .and_then(|Json(v)| v["password"].as_str())
        .unwrap_or("");
    let user = state
        .db
        .backend
        .find_by_id("User", &user_id)
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "User not found"))?;
    if password.is_empty() || !verify_password(password, user["password"].as_str().unwrap_or("")) {
        return Err(api_err(StatusCode::UNAUTHORIZED, "Invalid password confirmation."));
    }

    let memberships = state
        .db
        .backend
        .find("OrganizationMembership", json!({ "userId": user_id, "status": "active" }), Default::default())
        .await
        .unwrap_or_default();
    let mut sole_owner_orgs = Vec::new();
    for m in memberships {
        if m["role"].as_str() == Some("owner") {
            if let Some(oid) = m["organizationId"].as_str() {
                let all_members = state
                    .db
                    .backend
                    .find("OrganizationMembership", json!({ "organizationId": oid, "status": "active" }), Default::default())
                    .await
                    .unwrap_or_default();
                let other_members = all_members.iter().any(|om| om["userId"].as_str() != Some(user_id.as_str()));
                if other_members {
                    return Err(api_err(
                        StatusCode::CONFLICT,
                        "Cannot delete account while you own an organization with other active members.",
                    ));
                }
                sole_owner_orgs.push(oid.to_string());
            }
        }
    }

    for oid in sole_owner_orgs {
        for repo in ["Project", "AIProvider", "AIModel", "AgentConfiguration", "OrganizationSettings", "AuditLog", "UsageRecord", "Conversation", "Message", "FileAttachment", "OrganizationMembership"] {
            let _ = state.db.backend.delete_many(repo, json!({ "organizationId": oid })).await;
        }
        let _ = state.db.backend.delete_one("Organization", json!({ "_id": oid })).await;
    }
    for repo in ["Conversation", "Message", "FileAttachment", "UserPreferences", "OrganizationMembership", "UsageRecord"] {
        let _ = state.db.backend.delete_many(repo, json!({ "userId": user_id })).await;
    }
    state
        .db
        .backend
        .delete_one("User", json!({ "_id": user_id }))
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;
    Ok(Json(json!({ "message": "Account permanently deleted.", "redirectUrl": "/login.html" })))
}
