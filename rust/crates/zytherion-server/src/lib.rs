#![forbid(unsafe_code)]

//! Zytherion AI Native Rust HTTP/SSE Server & CLI Runtime (`zytherion-server`).

pub mod middleware;
pub mod routes_auth;
pub mod routes_chat;
pub mod routes_workspace;
pub mod state;

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, Method},
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;

use crate::state::AppState;

/// Construct complete Axum router with CSP headers, CORS, 8MB upload limit, and all API + static routes.
pub fn create_router(state: AppState) -> Router {
    let safe_frontend_url = if state
        .config
        .frontend_url
        .chars()
        .all(|c| !c.is_control() && !c.is_whitespace() && c != ';')
    {
        state.config.frontend_url.as_str()
    } else {
        "'self'"
    };
    let csp = format!(
        "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com 'wasm-unsafe-eval'; \
         script-src-attr 'none'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; \
         style-src-elem 'self' https://fonts.googleapis.com; style-src-attr 'unsafe-inline'; \
         font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; \
         connect-src 'self' https://aegisai-backend-ifvc.onrender.com https://zytherion-rust-backend.onrender.com {}; \
         object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
        safe_frontend_url
    );

    let cors = if state.config.node_env.eq_ignore_ascii_case("production") {
        let configured_frontend = state.config.frontend_url.clone();
        CorsLayer::new()
            .allow_origin(AllowOrigin::predicate(move |origin, _req_parts| {
                let Ok(s) = origin.to_str() else { return false };
                s == "https://zytherion-topaz.vercel.app"
                    || (!configured_frontend.is_empty() && s == configured_frontend)
                    || s.starts_with("https://zytherion-") && s.ends_with(".vercel.app")
                    || s.starts_with("http://localhost:")
                    || s.starts_with("http://127.0.0.1:")
            }))
            .allow_methods([Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE, Method::OPTIONS])
            .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE, header::HeaderName::from_static("x-organization-id")])
            .allow_credentials(true)
    } else {
        CorsLayer::permissive()
    };

    let mut router = Router::new()
        .route("/api/health", get(routes_workspace::health))
        // Auth routes
        .route("/api/auth/register", post(routes_auth::register))
        .route("/api/auth/verify/{token}", get(routes_auth::verify_email_token))
        .route("/api/auth/login", post(routes_auth::login))
        .route("/api/auth/refresh", post(routes_auth::refresh_token))
        .route("/api/auth/forgot-password", post(routes_auth::forgot_password))
        .route("/api/auth/reset-password", post(routes_auth::reset_password))
        // User routes
        .route("/api/user/profile", get(routes_auth::user_profile))
        .route("/api/user/change-password", post(routes_auth::change_password))
        .route(
            "/api/user/settings",
            get(routes_auth::get_user_settings)
                .post(routes_auth::save_user_settings)
                .put(routes_auth::save_user_settings),
        )
        .route(
            "/api/user/prompts",
            get(routes_auth::get_prompts).post(routes_auth::save_prompt),
        )
        .route("/api/user/prompts/{promptId}", delete(routes_auth::delete_prompt))
        .route("/api/user/logout-all-devices", post(routes_auth::logout_all_devices))
        .route("/api/user/delete-account", post(routes_auth::delete_account))
        .route("/api/user/account", delete(routes_auth::delete_account))
        // Org & Projects
        .route("/api/org", get(routes_workspace::get_org))
        .route("/api/org/settings", put(routes_workspace::put_org_settings))
        .route("/api/org/audit-logs", get(routes_workspace::get_audit_logs))
        .route(
            "/api/projects",
            get(routes_workspace::list_projects).post(routes_workspace::create_project),
        )
        .route(
            "/api/projects/{id}",
            put(routes_workspace::update_project).delete(routes_workspace::delete_project),
        )
        .route("/api/usage/summary", get(routes_workspace::usage_summary))
        // Providers & Models
        .route("/api/providers", get(routes_workspace::list_providers))
        .route("/api/providers/{providerKey}", put(routes_workspace::update_provider))
        .route("/api/providers/{providerKey}/test", post(routes_workspace::test_provider))
        .route(
            "/api/models",
            get(routes_workspace::list_models).post(routes_workspace::create_model),
        )
        .route("/api/models/default", post(routes_workspace::set_default_model))
        // Agents
        .route(
            "/api/agents",
            get(routes_workspace::list_agents).post(routes_workspace::create_agent),
        )
        .route(
            "/api/agents/{id}",
            put(routes_workspace::update_agent).delete(routes_workspace::delete_agent),
        )
        // Conversations & Attachments
        .route(
            "/api/conversations",
            get(routes_workspace::list_conversations).post(routes_workspace::create_conversation),
        )
        .route(
            "/api/conversations/{id}",
            get(routes_workspace::get_conversation)
                .patch(routes_workspace::patch_conversation)
                .delete(routes_workspace::delete_conversation),
        )
        .route(
            "/api/conversations/{id}/attachments",
            post(routes_workspace::upload_attachment),
        )
        .route(
            "/api/conversations/{id}/messages/{messageId}",
            patch(routes_workspace::edit_message).put(routes_workspace::edit_message),
        )
        // Chat & Streaming
        .route("/api/chat/stream", post(routes_chat::chat_stream))
        .route("/api/chat", post(routes_chat::chat_json))
        .route("/chat", post(routes_chat::chat_json))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .layer(cors)
        .layer(SetResponseHeaderLayer::overriding(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_str(&csp).expect("valid csp"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_FRAME_OPTIONS,
            HeaderValue::from_static("DENY"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("strict-origin-when-cross-origin"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::HeaderName::from_static("permissions-policy"),
            HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
        ))
        .with_state(state.clone());

    if let Some(dir) = &state.frontend_dir {
        if dir.exists() {
            let index_file = dir.join("index.html");
            router = router.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index_file)));
        }
    }

    router
}
