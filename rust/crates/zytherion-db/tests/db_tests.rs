#![forbid(unsafe_code)]

use serde_json::json;
use zytherion_db::bootstrap::provision_user_workspace;
use zytherion_db::{collection_name, Database, DbError, QueryOptions};
use zytherion_security::RuntimeConfig;

#[tokio::test]
async fn test_fail_closed_in_prod_and_workspace_bootstrap_seeds_8_agents() {
    let prod_cfg = RuntimeConfig {
        node_env: "production".into(),
        port: 3000,
        mongo_uri: None,
        jwt_secret: "prod-jwt-secret-0123456789".into(),
        refresh_token_secret: "prod-refresh-0123456789".into(),
        credential_encryption_key: "prod-enc-key-0123456789".into(),
        legacy_credential_keys: vec![],
        openrouter_api_key: None,
        tavily_api_key: None,
        serper_api_key: None,
        resend_api_key: None,
        frontend_url: "https://zytherion-topaz.vercel.app".into(),
        admin_email: None,
        admin_user_id: None,
        data_dir: "data".into(),
    };
    let res = Database::connect(&prod_cfg).await;
    assert!(matches!(res, Err(DbError::FailClosedLocalStoreInProduction)));

    assert_eq!(collection_name("User"), "users");
    assert_eq!(collection_name("UsageRecord"), "usagerecords");
    assert_eq!(collection_name("AuditLog"), "auditlogs");

    // Non-production LocalStore bootstrap check
    let db = Database::in_memory_test();
    let user = db
        .backend
        .create(
            "User",
            json!({ "email": "dev@zytherion.ai", "name": "Dev", "password": "hash", "verified": true }),
        )
        .await
        .unwrap();

    let dev_cfg = RuntimeConfig {
        node_env: "test".into(),
        ..prod_cfg
    };
    let org_id = provision_user_workspace(&db, &user, &dev_cfg).await.unwrap();

    let agents = db
        .backend
        .find("AgentConfiguration", json!({ "organizationId": org_id }), QueryOptions::default())
        .await
        .unwrap();
    assert_eq!(agents.len(), 8);

    let models = db
        .backend
        .find("AIModel", json!({ "organizationId": org_id }), QueryOptions::default())
        .await
        .unwrap();
    assert!(models.iter().any(|m| m["modelIdentifier"] == "openai/gpt-4o-mini"));
    assert!(models.iter().any(|m| m["modelIdentifier"] == "openrouter/free"));
}
