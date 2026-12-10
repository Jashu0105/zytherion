#![forbid(unsafe_code)]

use hmac::{Hmac, Mac};
use sha2::Sha256;
use serde_json::json;
use zytherion_platform::{
    handle_acp_initialize, resolve_sandboxed_path, verify_hmac_sha256_hex, AcpRequest,
    CuaController, PlatformError, PrincipalKind, ServerlessCuaStub, TypertFrame, TypertPrincipal,
    TypertRouter,
};

#[tokio::test]
async fn test_platform_typert_acp_im_sandbox_and_cua_boundary() {
    // Typert ACL
    let mut router = TypertRouter::default();
    router.register_principal(TypertPrincipal {
        id: "web-1".into(),
        kind: PrincipalKind::WebClient,
        allowed_prefixes: vec!["session.".into()],
    });
    assert!(router
        .authorize(
            "web-1",
            &TypertFrame {
                stream_id: 1,
                method: "session.list".into(),
                params: json!({}),
                correlation_id: None
            }
        )
        .is_ok());
    assert!(matches!(
        router.authorize(
            "web-1",
            &TypertFrame {
                stream_id: 2,
                method: "admin.shutdown".into(),
                params: json!({}),
                correlation_id: None
            }
        ),
        Err(PlatformError::TypertAccessDenied { .. })
    ));

    // ACP JSON-RPC 2.0
    let req = AcpRequest::parse(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#).unwrap();
    let resp = handle_acp_initialize(&req);
    assert_eq!(resp.result.unwrap()["protocolVersion"], json!("1.0"));

    // IM HMAC-SHA256 webhook verification
    let mut mac = Hmac::<Sha256>::new_from_slice(b"im-secret").unwrap();
    mac.update(b"payload-body");
    let sig = hex::encode(mac.finalize().into_bytes());
    assert!(verify_hmac_sha256_hex("im-secret", b"payload-body", &sig));
    assert!(!verify_hmac_sha256_hex("im-secret", b"tampered", &sig));

    // Sandbox path escape guard
    let tmp = std::env::temp_dir();
    assert!(matches!(
        resolve_sandboxed_path(&tmp, std::path::Path::new("../../etc/passwd")),
        Err(PlatformError::SandboxViolation(_))
    ));

    // Honest serverless CUA boundary
    let stub = ServerlessCuaStub;
    assert!(matches!(
        stub.capture_screenshot().await,
        Err(PlatformError::UnsupportedRuntime { .. })
    ));
}
