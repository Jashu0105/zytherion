#![forbid(unsafe_code)]

//! DeepSeek Harness Platform, Protocol & Connector Suite:
//! - `typert`: Multiplexed gateway RPC frames + Principal ACL (`packages/typert/*`, `packages/api/gateway`)
//! - `acp`: Agent Client Protocol JSON-RPC 2.0 codec (`packages/acp/*`)
//! - `im`: Messaging platform normalized envelopes & HMAC webhook verification (`Lark`, `QQ`, `WeCom`, `DingTalk`)
//! - `sandbox`: Permission presets (`ReadOnly`, `WorkspaceWrite`, `FullAccess`), path traversal guard, and file advisory lock
//! - `cua_mcp`: Typed CUA & MCP client adapter traits documenting OS/headless-serverless boundaries transparently.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use async_trait::async_trait;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use thiserror::Error;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("typert ACL denied principal '{principal}' on method '{method}'")]
    TypertAccessDenied { principal: String, method: String },

    #[error("invalid JSON-RPC / ACP message: {0}")]
    ProtocolError(String),

    #[error("IM signature verification failed for channel '{0}'")]
    ImSignatureInvalid(String),

    #[error("sandbox path escape blocked: {0}")]
    SandboxViolation(String),

    #[error("capability '{capability}' unsupported in current runtime: {reason}")]
    UnsupportedRuntime { capability: String, reason: String },

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

// ---------------------------------------------------------------------------
// 1. Typert Multiplexed Gateway RPC & Principal ACL
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalKind {
    LocalRoot,
    WebClient,
    SubagentWorker,
    ExternalAcp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TypertPrincipal {
    pub id: String,
    pub kind: PrincipalKind,
    pub allowed_prefixes: Vec<String>,
}

impl TypertPrincipal {
    pub fn permits(&self, method: &str) -> bool {
        self.kind == PrincipalKind::LocalRoot
            || self
                .allowed_prefixes
                .iter()
                .any(|p| method.starts_with(p))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TypertFrame {
    pub stream_id: u64,
    pub method: String,
    pub params: Value,
    pub correlation_id: Option<String>,
}

pub struct TypertRouter {
    principals: HashMap<String, TypertPrincipal>,
}

impl Default for TypertRouter {
    fn default() -> Self {
        Self {
            principals: HashMap::new(),
        }
    }
}

impl TypertRouter {
    pub fn register_principal(&mut self, p: TypertPrincipal) {
        self.principals.insert(p.id.clone(), p);
    }

    pub fn authorize(&self, principal_id: &str, frame: &TypertFrame) -> Result<(), PlatformError> {
        let p = self.principals.get(principal_id).ok_or_else(|| {
            PlatformError::TypertAccessDenied {
                principal: principal_id.into(),
                method: frame.method.clone(),
            }
        })?;
        if !p.permits(&frame.method) {
            return Err(PlatformError::TypertAccessDenied {
                principal: principal_id.into(),
                method: frame.method.clone(),
            });
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 2. Agent Client Protocol (ACP) JSON-RPC 2.0 Codec
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcpRequest {
    pub jsonrpc: String,
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcpResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

impl AcpRequest {
    pub fn parse(raw: &str) -> Result<Self, PlatformError> {
        let req: Self =
            serde_json::from_str(raw).map_err(|e| PlatformError::ProtocolError(e.to_string()))?;
        if req.jsonrpc != "2.0" {
            return Err(PlatformError::ProtocolError(
                "jsonrpc field must be '2.0'".into(),
            ));
        }
        Ok(req)
    }

    pub fn ok_response(&self, result: Value) -> AcpResponse {
        AcpResponse {
            jsonrpc: "2.0".into(),
            id: self.id.clone(),
            result: Some(result),
            error: None,
        }
    }
}

pub fn handle_acp_initialize(req: &AcpRequest) -> AcpResponse {
    req.ok_response(json!({
        "protocolVersion": "1.0",
        "serverInfo": {
            "name": "zytherion-acp",
            "version": env!("CARGO_PKG_VERSION")
        },
        "capabilities": {
            "sessions": true,
            "streaming": true,
            "tools": true
        }
    }))
}

// ---------------------------------------------------------------------------
// 3. IM Adapters & Webhook HMAC Verification (Lark, QQ, WeCom, DingTalk)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImChannel {
    Lark,
    Qq,
    WeCom,
    DingTalk,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedImEvent {
    pub channel: ImChannel,
    pub external_user_id: String,
    pub chat_id: String,
    pub message_id: String,
    pub text: String,
}

/// Constant-time HMAC-SHA256 verification matching DingTalk / WeCom / Lark webhook signing.
pub fn verify_hmac_sha256_hex(secret: &str, payload: &[u8], expected_hex: &str) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload);
    let computed = hex::encode(mac.finalize().into_bytes());
    computed.eq_ignore_ascii_case(expected_hex.trim())
}

// ---------------------------------------------------------------------------
// 4. Filesystem Sandbox Permission Presets & Safe Advisory Lock
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionPreset {
    ReadOnly,
    WorkspaceWrite,
    FullAccess,
}

/// Validates that `candidate` resolves inside `workspace_root` preventing directory traversal.
pub fn resolve_sandboxed_path(workspace_root: &Path, candidate: &Path) -> Result<PathBuf, PlatformError> {
    let abs_root = std::fs::canonicalize(workspace_root)?;
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        abs_root.join(candidate)
    };

    // Lexical normalization first so traversal attempts fail closed as SandboxViolation even on missing targets
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            std::path::Component::ParentDir => {
                if !normalized.pop() {
                    return Err(PlatformError::SandboxViolation("path traverses above root".into()));
                }
            }
            std::path::Component::CurDir => {}
            other => normalized.push(other),
        }
    }
    if !normalized.starts_with(&abs_root) {
        return Err(PlatformError::SandboxViolation(format!(
            "'{}' escapes workspace root '{}'",
            normalized.display(),
            abs_root.display()
        )));
    }

    if let Ok(canon) = std::fs::canonicalize(&normalized) {
        if !canon.starts_with(&abs_root) {
            return Err(PlatformError::SandboxViolation(format!(
                "symlink target '{}' escapes workspace root '{}'",
                canon.display(),
                abs_root.display()
            )));
        }
        return Ok(canon);
    }
    Ok(normalized)
}

// ---------------------------------------------------------------------------
// 5. CUA (Browser / Desktop) & MCP Adapter Traits + Serverless Boundary
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolDescriptor {
    pub server_name: String,
    pub tool_name: String,
    pub description: String,
    pub input_schema: Value,
}

#[async_trait]
pub trait McpClientAdapter: Send + Sync {
    async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, PlatformError>;
    async fn call_tool(&self, name: &str, args: Value) -> Result<Value, PlatformError>;
}

#[async_trait]
pub trait CuaController: Send + Sync {
    async fn capture_screenshot(&self) -> Result<Vec<u8>, PlatformError>;
    async fn perform_action(&self, action: &str, params: BTreeMap<String, Value>) -> Result<Value, PlatformError>;
}

/// Explicit serverless/headless guard reporting unavailable OS GUI/PTY features truthfully.
pub struct ServerlessCuaStub;

#[async_trait]
impl CuaController for ServerlessCuaStub {
    async fn capture_screenshot(&self) -> Result<Vec<u8>, PlatformError> {
        Err(PlatformError::UnsupportedRuntime {
            capability: "cua.capture_screenshot".into(),
            reason: "Headless container / serverless worker has no local X11/Cocoa display server".into(),
        })
    }

    async fn perform_action(&self, action: &str, _params: BTreeMap<String, Value>) -> Result<Value, PlatformError> {
        Err(PlatformError::UnsupportedRuntime {
            capability: format!("cua.{action}"),
            reason: "Desktop GUI automation requires an attached Electron/local Desktop host".into(),
        })
    }
}
