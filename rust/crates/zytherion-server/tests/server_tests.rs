#![forbid(unsafe_code)]

use std::sync::Arc;
use base64::Engine;
use reqwest::Client;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use zytherion_db::Database;
use zytherion_llm::{AdapterCredentials, MockAdapter, StreamChunk, TokenUsage};
use zytherion_security::RuntimeConfig;
use zytherion_server::create_router;
use zytherion_server::state::AppState;

async fn spawn_test_server() -> (String, AppState) {
    let cfg = RuntimeConfig {
        node_env: "test".into(),
        port: 0,
        mongo_uri: None,
        jwt_secret: "test-jwt-secret-0123456789".into(),
        refresh_token_secret: "test-refresh-secret-0123456789".into(),
        credential_encryption_key: "test-cred-key-0123456789".into(),
        legacy_credential_keys: vec![],
        openrouter_api_key: Some("sk-or-test".into()),
        tavily_api_key: None,
        serper_api_key: None,
        resend_api_key: None,
        frontend_url: "http://localhost:3000".into(),
        admin_email: None,
        admin_user_id: None,
        data_dir: "data".into(),
    };
    let db = Database::in_memory_test();
    let state = AppState::build(cfg, db, None);
    state.llm.register_adapter(
        "openrouter",
        Arc::new(MockAdapter::new(
            "openrouter",
            vec![
                Ok(vec![
                    StreamChunk::TextDelta { text: "Hello from Rust SSE!".into() },
                    StreamChunk::Usage {
                        usage: TokenUsage {
                            prompt_tokens: 12,
                            completion_tokens: 6,
                            total_tokens: 18,
                            reasoning_tokens: None,
                            cached_tokens: None,
                        },
                    },
                    StreamChunk::Finished { finish_reason: "stop".into() },
                ]),
                Ok(vec![
                    StreamChunk::TextDelta { text: "Hello from JSON endpoint!".into() },
                    StreamChunk::Finished { finish_reason: "stop".into() },
                ]),
            ],
        )),
    );
    state.llm.set_credentials(AdapterCredentials {
        provider_key: "openrouter".into(),
        api_key: "sk-or-test".into(),
        base_url: None,
        organization_header: None,
        attribution_referer: None,
        attribution_title: None,
    });

    let app = create_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://127.0.0.1:{port}"), state)
}

#[tokio::test]
async fn test_full_http_api_auth_rbac_upload_and_chat_sse_parity() {
    let (base, _) = spawn_test_server().await;
    let client = Client::new();

    // 1. Health + Security CSP headers check
    let health_resp = client.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(health_resp.status(), 200);
    assert!(health_resp.headers().contains_key("content-security-policy"));
    assert_eq!(health_resp.headers().get("x-frame-options").unwrap(), "DENY");
    let health_json: Value = health_resp.json().await.unwrap();
    assert_eq!(health_json["status"], "ok");
    assert_eq!(health_json["runtime"], "rust");

    // 2. Register + Login + Refresh rotation
    let reg = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({ "email": "alice@example.com", "password": "Password123!", "name": "Alice" }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg.status(), 201);

    let login: Value = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "email": "alice@example.com", "password": "Password123!" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["accessToken"].as_str().unwrap().to_string();
    let refresh_1 = login["refreshToken"].as_str().unwrap().to_string();

    // Old refresh works once, then rotated hash invalidates replay
    let ref_resp = client
        .post(format!("{base}/api/auth/refresh"))
        .json(&json!({ "refreshToken": refresh_1 }))
        .send()
        .await
        .unwrap();
    assert_eq!(ref_resp.status(), 200);
    let replay_resp = client
        .post(format!("{base}/api/auth/refresh"))
        .json(&json!({ "refreshToken": refresh_1 }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), 401);

    // 3. Non-admin RBAC: /api/providers denied, /api/models filtered to openrouter only
    let prov_resp = client
        .get(format!("{base}/api/providers"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(prov_resp.status(), 403);

    let models_json: Value = client
        .get(format!("{base}/api/models"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let models = models_json["models"].as_array().unwrap();
    assert!(!models.is_empty());
    assert!(models.iter().all(|m| m["providerKey"] == "openrouter"));

    // 4. Create conversation + test SVG upload block
    let conv_json: Value = client
        .post(format!("{base}/api/conversations"))
        .bearer_auth(&token)
        .json(&json!({ "title": "Parity Test" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv_json["conversation"]["_id"].as_str().unwrap();

    let svg_b64 = base64::engine::general_purpose::STANDARD.encode(b"<svg></svg>");
    let svg_resp = client
        .post(format!("{base}/api/conversations/{conv_id}/attachments"))
        .bearer_auth(&token)
        .json(&json!({ "filename": "evil.svg", "mimeType": "image/svg+xml", "contentBase64": svg_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(svg_resp.status(), 400);

    // 5. SSE chat stream + JSON chat endpoint
    let sse_text = client
        .post(format!("{base}/api/chat/stream"))
        .bearer_auth(&token)
        .json(&json!({ "conversationId": conv_id, "message": "Hello Rust" }))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(sse_text.contains("event: meta"));
    assert!(sse_text.contains("Hello from Rust SSE!"));
    assert!(sse_text.contains("event: done"));

    let json_chat: Value = client
        .post(format!("{base}/api/chat"))
        .bearer_auth(&token)
        .json(&json!({ "conversationId": conv_id, "message": "Second turn" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(json_chat["reply"], "Hello from JSON endpoint!");

    // 6. Usage recorded
    let usage: Value = client
        .get(format!("{base}/api/usage/summary"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(usage["summary"]["totalRequests"], 2);
}

#[tokio::test]
async fn test_phase1_security_regressions() {
    use std::time::Duration;
    use zytherion_security::generate_email_verification_token;
    use zytherion_server::middleware::RateLimiter;

    // 1. RateLimiter enforces in production, skips in test
    let limiter = RateLimiter::new(Duration::from_secs(60), 2);
    assert!(limiter.check("1.2.3.4", "production").is_ok());
    assert!(limiter.check("1.2.3.4", "production").is_ok());
    assert!(limiter.check("1.2.3.4", "production").is_err());
    assert!(limiter.check("1.2.3.4", "test").is_ok());

    let (base, state) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // Register & login admin user
    client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "email": "jaswanth95733@gmail.com",
            "password": "StrongPassword123!",
            "name": "Admin"
        }))
        .send()
        .await
        .unwrap();
    let login_res: Value = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({
            "email": "jaswanth95733@gmail.com",
            "password": "StrongPassword123!"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let admin_token = login_res["accessToken"].as_str().unwrap().to_string();

    // 2. Email verification compat with { email } JWT
    let email_tok =
        generate_email_verification_token("jaswanth95733@gmail.com", &state.config.jwt_secret)
            .unwrap();
    let verify_res = client
        .get(format!("{base}/api/auth/verify/{email_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(verify_res.status(), 200);

    // 3. SSRF baseUrl rejection on PUT /api/providers/openrouter
    let ssrf_res = client
        .put(format!("{base}/api/providers/openrouter"))
        .bearer_auth(&admin_token)
        .json(&json!({ "baseUrl": "http://127.0.0.1:8080/v1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_res.status(), 400);

    // 4. encryptedApiKey absent from PUT /api/providers/openrouter response
    let prov_res: Value = client
        .put(format!("{base}/api/providers/openrouter"))
        .bearer_auth(&admin_token)
        .json(&json!({ "apiKey": "sk-or-v1-test-key", "baseUrl": "https://openrouter.ai/api/v1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(prov_res["provider"].get("encryptedApiKey").is_none());
    assert_eq!(prov_res["provider"]["hasApiKey"], true);

    // 5. Non-image .svg upload rejected
    let conv: Value = client
        .post(format!("{base}/api/conversations"))
        .bearer_auth(&admin_token)
        .json(&json!({ "title": "Sec Test" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv["conversation"]["_id"].as_str().unwrap();
    let svg_res = client
        .post(format!("{base}/api/conversations/{conv_id}/attachments"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "filename": "xss.svg",
            "mimeType": "text/plain",
            "textContent": "<svg onload=alert(1)/>"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(svg_res.status(), 400);

    // 6. Non-admin cannot enable specialistDelegation
    client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "email": "member@zytherion.ai",
            "password": "StrongPassword123!",
            "name": "Member"
        }))
        .send()
        .await
        .unwrap();
    let user_login: Value = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({
            "email": "member@zytherion.ai",
            "password": "StrongPassword123!"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let member_token = user_login["accessToken"].as_str().unwrap().to_string();
    let del_res = client
        .post(format!("{base}/api/agents"))
        .bearer_auth(&member_token)
        .json(&json!({
            "name": "Sneaky Agent",
            "systemInstructions": "hi",
            "specialistDelegation": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(del_res.status(), 403);
}
