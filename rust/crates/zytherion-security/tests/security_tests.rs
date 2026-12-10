#![forbid(unsafe_code)]

use base64::Engine;
use serde_json::Value;
use zytherion_security::{
    decrypt_secret_with_migration, encrypt_secret, generate_access_token,
    generate_email_verification_token, generate_refresh_token, hash_password, hash_token,
    is_platform_admin_user, sanitize_filename, timing_safe_token_match, validate_image_upload,
    validate_outbound_url, validate_password_strength, validate_text_upload, verify_access_token,
    verify_email_token_claims, verify_password, verify_refresh_token, RuntimeConfig, SecurityError,
};

#[test]
fn test_aes256_gcm_node_format_and_legacy_rotation() {
    let ct = encrypt_secret("sk-or-v1-secret-value", "primary-key-32").unwrap();
    let envelope: Value = serde_json::from_str(&ct).unwrap();
    assert_eq!(envelope["v"], 2);
    assert!(envelope["iv"].as_str().unwrap().len() >= 16);
    assert!(envelope["tag"].as_str().unwrap().len() >= 20);

    // Same key decrypts cleanly
    let dec = decrypt_secret_with_migration(&ct, "primary-key-32", &[]).unwrap();
    assert_eq!(dec.plaintext, "sk-or-v1-secret-value");
    assert!(!dec.used_legacy_key);

    // Rotated primary decrypts ciphertext encrypted with old key
    let dec_rot =
        decrypt_secret_with_migration(&ct, "new-primary-key", &["primary-key-32".into()]).unwrap();
    assert_eq!(dec_rot.plaintext, "sk-or-v1-secret-value");
    assert!(dec_rot.used_legacy_key);
}

#[test]
fn test_bcrypt_jwt_and_refresh_hash_rotation() {
    assert!(validate_password_strength("weak").is_err());
    assert!(validate_password_strength("StrongPass123!").is_ok());

    let h = hash_password("StrongPass123!").unwrap();
    assert!(verify_password("StrongPass123!", &h));
    assert!(!verify_password("WrongPass!", &h));

    let access = generate_access_token("u1", "user@zytherion.ai", Some("org1"), "jwt-secret-123").unwrap();
    let claims = verify_access_token(&access, "jwt-secret-123").unwrap();
    assert_eq!(claims.id, "u1");
    assert_eq!(claims.organization_id.as_deref(), Some("org1"));

    let refresh = generate_refresh_token("u1", "refresh-secret-123").unwrap();
    let rc = verify_refresh_token(&refresh, "refresh-secret-123").unwrap();
    assert_eq!(rc.id, "u1");

    let hashed = hash_token(&refresh);
    assert_eq!(hashed.len(), 64);
    assert!(timing_safe_token_match(&hashed, &hash_token(&refresh)));
}

#[test]
fn test_upload_magic_bytes_and_admin_guard() {
    // 1x1 PNG header
    let png_header = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];
    let png_b64 = base64::engine::general_purpose::STANDARD.encode(&png_header);
    assert!(validate_image_upload("icon.png", "image/png", &png_b64).is_ok());

    // Spoofed SVG or mismatched binary
    assert!(matches!(
        validate_image_upload("xss.svg", "image/svg+xml", &png_b64),
        Err(SecurityError::UnsafeUpload(_))
    ));
    assert!(matches!(
        validate_image_upload("fake.jpg", "image/jpeg", &png_b64),
        Err(SecurityError::UnsafeUpload(_))
    ));

    let cfg = RuntimeConfig {
        node_env: "test".into(),
        port: 3000,
        mongo_uri: None,
        jwt_secret: "j".into(),
        refresh_token_secret: "r".into(),
        credential_encryption_key: "c".into(),
        legacy_credential_keys: vec![],
        openrouter_api_key: None,
        tavily_api_key: None,
        serper_api_key: None,
        resend_api_key: None,
        frontend_url: "http://localhost:3000".into(),
        admin_email: None,
        admin_user_id: None,
        data_dir: "data".into(),
    };
    assert!(is_platform_admin_user("u1", "jaswanth95733@gmail.com", "owner", &cfg));
    assert!(!is_platform_admin_user("u2", "random@example.com", "owner", &cfg));
}

#[test]
fn test_ssrf_validate_outbound_url() {
    assert!(validate_outbound_url("https://api.openai.com/v1").is_ok());
    assert!(validate_outbound_url("http://127.0.0.1:8080/v1").is_err());
    assert!(validate_outbound_url("http://169.254.169.254/latest/meta-data").is_err());
    assert!(validate_outbound_url("http://10.0.0.1/internal").is_err());
    assert!(validate_outbound_url("http://localhost:3000/api").is_err());
    assert!(validate_outbound_url("file:///etc/passwd").is_err());
}

#[test]
fn test_validate_text_upload_and_sanitize_filename() {
    assert_eq!(sanitize_filename("../../evil<script>.txt"), "_.._evil_script_.txt");
    assert!(validate_text_upload("notes.txt", "text/plain", Some("hello world"), None).is_ok());
    assert!(matches!(
        validate_text_upload("xss.svg", "image/svg+xml", Some("<svg/>"), None),
        Err(SecurityError::UnsafeUpload(_))
    ));
    assert!(matches!(
        validate_text_upload("doc.pdf", "application/pdf", Some("%PDF-1.4"), None),
        Err(SecurityError::UnsafeUpload(_))
    ));
    assert!(matches!(
        validate_text_upload("bin.exe", "application/octet-stream", Some("MZ"), None),
        Err(SecurityError::UnsafeUpload(_))
    ));
    let oversized = "a".repeat(5 * 1024 * 1024 + 1);
    assert!(matches!(
        validate_text_upload("big.txt", "text/plain", Some(&oversized), None),
        Err(SecurityError::UnsafeUpload(_))
    ));
}

#[test]
fn test_email_verification_token_node_compat() {
    let secret = "test-jwt-secret-123456";
    let token = generate_email_verification_token("user@zytherion.ai", secret).unwrap();
    let email = verify_email_token_claims(&token, secret).unwrap();
    assert_eq!(email, "user@zytherion.ai");

    let access = generate_access_token("u1", "access@zytherion.ai", None, secret).unwrap();
    let email2 = verify_email_token_claims(&access, secret).unwrap();
    assert_eq!(email2, "access@zytherion.ai");
}

#[test]
fn test_production_requires_distinct_credential_encryption_key() {
    std::env::set_var("NODE_ENV", "production");
    std::env::set_var("JWT_SECRET", "prod-jwt-secret-strong-123456");
    std::env::set_var("REFRESH_TOKEN_SECRET", "prod-refresh-secret-strong-123456");
    std::env::set_var("CREDENTIAL_ENCRYPTION_KEY", "prod-jwt-secret-strong-123456");
    let err = RuntimeConfig::from_env();
    assert!(err.is_err());

    std::env::set_var("CREDENTIAL_ENCRYPTION_KEY", "prod-cred-key-distinct-123456");
    std::env::set_var("MONGO_URI", "mongodb://localhost:27017/zytherion");
    let ok = RuntimeConfig::from_env();
    assert!(ok.is_ok(), "expected ok, got: {:?}", ok.err());

    std::env::remove_var("NODE_ENV");
    std::env::remove_var("JWT_SECRET");
    std::env::remove_var("REFRESH_TOKEN_SECRET");
    std::env::remove_var("CREDENTIAL_ENCRYPTION_KEY");
    std::env::remove_var("MONGO_URI");
}
