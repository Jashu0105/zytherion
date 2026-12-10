#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::{json, Value};
use zytherion_security::{is_platform_admin_user, verify_access_token};

use crate::state::AppState;

pub type ApiError = (StatusCode, Json<Value>);

pub fn api_err(status: StatusCode, msg: impl Into<String>) -> ApiError {
    (status, Json(json!({ "message": msg.into() })))
}

#[derive(Debug, Clone)]
pub struct AuthOrgContext {
    pub user: Value,
    pub user_id: String,
    pub organization: Value,
    pub organization_id: String,
    pub membership_role: String,
    pub is_platform_admin: bool,
}

pub fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    let auth = headers.get(axum::http::header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = auth.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") || token.trim().is_empty() {
        return None;
    }
    Some(token.trim())
}

/// Authenticate JWT access token (matching `authenticateToken`).
pub fn authenticate_jwt(headers: &HeaderMap, state: &AppState) -> Result<String, ApiError> {
    let token = extract_bearer(headers)
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Authentication required. Missing access token."))?;
    let claims = verify_access_token(token, &state.config.jwt_secret)
        .map_err(|_| api_err(StatusCode::UNAUTHORIZED, "Invalid or expired session token."))?;
    Ok(claims.id)
}

/// Authenticate + resolve isolated organization membership (matching `attachOrganizationContext`).
pub async fn resolve_auth_org(
    headers: &HeaderMap,
    State(state): State<AppState>,
) -> Result<AuthOrgContext, ApiError> {
    let user_id = authenticate_jwt(headers, &state)?;
    let requested_org = headers
        .get("x-organization-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let memberships = state
        .db
        .backend
        .find(
            "OrganizationMembership",
            json!({ "userId": user_id, "status": "active" }),
            Default::default(),
        )
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?;

    if memberships.is_empty() {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "No active organization membership found for user.",
        ));
    }

    let user = state
        .db
        .backend
        .find_by_id("User", &user_id)
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::UNAUTHORIZED, "Invalid session user."))?;

    let membership = if let Some(req_oid) = requested_org {
        memberships
            .into_iter()
            .find(|m| m["organizationId"].as_str() == Some(req_oid))
            .ok_or_else(|| api_err(StatusCode::FORBIDDEN, "Access denied for requested organization."))?
    } else {
        let def_oid = user["defaultOrganizationId"].as_str();
        memberships
            .iter()
            .find(|m| def_oid.is_some() && m["organizationId"].as_str() == def_oid)
            .cloned()
            .unwrap_or_else(|| memberships[0].clone())
    };

    let org_id = membership["organizationId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let organization = state
        .db
        .backend
        .find_by_id("Organization", &org_id)
        .await
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error."))?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Organization not found."))?;

    let role = membership["role"].as_str().unwrap_or("member").to_string();
    let email = user["email"].as_str().unwrap_or_default();
    let is_admin = is_platform_admin_user(&user_id, email, &role, &state.config);

    Ok(AuthOrgContext {
        user,
        user_id,
        organization,
        organization_id: org_id,
        membership_role: role,
        is_platform_admin: is_admin,
    })
}

pub fn require_not_viewer(ctx: &AuthOrgContext) -> Result<(), ApiError> {
    if ctx.membership_role == "viewer" {
        return Err(api_err(
            StatusCode::FORBIDDEN,
            "Read-only viewer role cannot modify workspace resources.",
        ));
    }
    Ok(())
}

pub fn extract_client_ip(headers: &HeaderMap) -> String {
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = xff.split(',').next().map(str::trim).filter(|s| !s.is_empty()) {
            return first.to_string();
        }
    }
    if let Some(real_ip) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
        let trimmed = real_ip.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "unknown".to_string()
}

#[derive(Clone, Debug)]
pub struct RateLimiter {
    window: Duration,
    max_requests: usize,
    buckets: Arc<Mutex<HashMap<String, Vec<Instant>>>>,
}

impl RateLimiter {
    pub fn new(window: Duration, max_requests: usize) -> Self {
        Self {
            window,
            max_requests,
            buckets: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn check(&self, key: &str, node_env: &str) -> Result<(), ApiError> {
        if node_env == "test" {
            return Ok(());
        }
        let now = Instant::now();
        let mut buckets = self.buckets.lock().unwrap();
        let entries = buckets.entry(key.to_string()).or_default();
        entries.retain(|ts| now.duration_since(*ts) < self.window);
        if entries.len() >= self.max_requests {
            return Err(api_err(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many requests. Please try again later.",
            ));
        }
        entries.push(now);
        Ok(())
    }
}
