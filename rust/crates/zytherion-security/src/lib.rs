#![forbid(unsafe_code)]

//! Zytherion Security & Cryptographic Compatibility Layer:
//! - Byte-exact Node AES-256-GCM (`v: 2`, 12B IV, 16B tag) credential encryption & key rotation
//! - `bcrypt` (`$2a$/$2b$/$2y$`) password verification & policy strength checks
//! - `jsonwebtoken` HS256 access (4h) & refresh (14d) tokens + SHA-256 hashed refresh rotation
//! - Constant-time token matching, platform-admin boundary checks, fail-closed prod env validation
//! - Binary image magic-byte inspection & strict base64 upload sanitization.

use std::path::PathBuf;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::{Duration, Utc};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

pub const PRIMARY_PLATFORM_ADMIN_EMAIL: &str = "jaswanth95733@gmail.com";
pub const MAX_ATTACHMENT_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum SecurityError {
    #[error("fail-closed production configuration error: {0}")]
    FailClosedConfig(String),

    #[error("encryption failed: {0}")]
    EncryptionFailed(String),

    #[error("decryption failed: {0}")]
    DecryptionFailed(String),

    #[error("JWT error: {0}")]
    Jwt(#[from] jsonwebtoken::errors::Error),

    #[error("password hash error: {0}")]
    Bcrypt(#[from] bcrypt::BcryptError),

    #[error("password validation failed: {0}")]
    WeakPassword(String),

    #[error("upload security check failed: {0}")]
    UnsafeUpload(String),
}

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub node_env: String,
    pub port: u16,
    pub mongo_uri: Option<String>,
    pub jwt_secret: String,
    pub refresh_token_secret: String,
    pub credential_encryption_key: String,
    pub legacy_credential_keys: Vec<String>,
    pub openrouter_api_key: Option<String>,
    pub tavily_api_key: Option<String>,
    pub serper_api_key: Option<String>,
    pub resend_api_key: Option<String>,
    pub frontend_url: String,
    pub admin_email: Option<String>,
    pub admin_user_id: Option<String>,
    pub data_dir: PathBuf,
}

impl RuntimeConfig {
    pub fn from_env() -> Result<Self, SecurityError> {
        let node_env = std::env::var("NODE_ENV").unwrap_or_else(|_| "development".into());
        let port = std::env::var("PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(3000);
        let mongo_uri = std::env::var("MONGO_URI")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let is_prod = node_env.eq_ignore_ascii_case("production");

        let jwt_secret = std::env::var("JWT_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if is_prod {
                    String::new()
                } else {
                    "zytherion-dev-jwt-secret-local-only-32bytes".into()
                }
            });

        let refresh_token_secret = std::env::var("REFRESH_TOKEN_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if is_prod {
                    String::new()
                } else {
                    "zytherion-dev-refresh-secret-local-only-32".into()
                }
            });

        let credential_encryption_key = std::env::var("CREDENTIAL_ENCRYPTION_KEY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if is_prod {
                    String::new()
                } else {
                    "zytherion-dev-cred-key-local-only-32".into()
                }
            });

        if is_prod {
            if mongo_uri.is_none() {
                return Err(SecurityError::FailClosedConfig(
                    "MONGO_URI is required in production (LocalStore fallback is forbidden)".into(),
                ));
            }
            if jwt_secret.len() < 16 || is_placeholder_secret(&jwt_secret) {
                return Err(SecurityError::FailClosedConfig(
                    "JWT_SECRET missing or insecure placeholder in production".into(),
                ));
            }
            if refresh_token_secret.len() < 16 || is_placeholder_secret(&refresh_token_secret) {
                return Err(SecurityError::FailClosedConfig(
                    "REFRESH_TOKEN_SECRET missing or insecure placeholder in production".into(),
                ));
            }
            if credential_encryption_key.len() < 16
                || is_placeholder_secret(&credential_encryption_key)
                || credential_encryption_key == jwt_secret
            {
                return Err(SecurityError::FailClosedConfig(
                    "Dedicated CREDENTIAL_ENCRYPTION_KEY (distinct from JWT_SECRET) is required in production"
                        .into(),
                ));
            }
        }

        let mut legacy = Vec::new();
        for var in [
            "LEGACY_CREDENTIAL_KEY",
            "OLD_CREDENTIAL_ENCRYPTION_KEY",
            "LEGACY_JWT_SECRET",
            "OLD_JWT_SECRET",
        ] {
            if let Ok(val) = std::env::var(var) {
                if !val.trim().is_empty() {
                    legacy.push(val);
                }
            }
        }
        if !jwt_secret.is_empty() && jwt_secret != credential_encryption_key {
            legacy.push(jwt_secret.clone());
        }

        let data_dir = std::env::var("DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("./data"));

        Ok(Self {
            node_env,
            port,
            mongo_uri,
            jwt_secret,
            refresh_token_secret,
            credential_encryption_key,
            legacy_credential_keys: legacy,
            openrouter_api_key: std::env::var("OPENROUTER_API_KEY").ok().filter(|s| !s.trim().is_empty()),
            tavily_api_key: std::env::var("TAVILY_API_KEY").ok().filter(|s| !s.trim().is_empty()),
            serper_api_key: std::env::var("SERPER_API_KEY").ok().filter(|s| !s.trim().is_empty()),
            resend_api_key: std::env::var("RESEND_API_KEY").ok().filter(|s| !s.trim().is_empty()),
            frontend_url: std::env::var("FRONTEND_URL")
                .unwrap_or_else(|_| "http://localhost:3000".into()),
            admin_email: std::env::var("ADMIN_EMAIL").ok().filter(|s| !s.trim().is_empty()),
            admin_user_id: std::env::var("ADMIN_USER_ID").ok().filter(|s| !s.trim().is_empty()),
            data_dir,
        })
    }
}

fn is_placeholder_secret(s: &str) -> bool {
    let lower = s.to_lowercase();
    lower.contains("changeme")
        || lower.contains("example")
        || lower.contains("your_")
        || lower.contains("default-secret")
        || lower.contains("dev-jwt-secret")
        || lower.contains("dev-refresh-secret")
        || lower.contains("dev-cred-key")
}

// ---------------------------------------------------------------------------
// Byte-exact Node AES-256-GCM compatibility (`src/security/crypto.js`)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
struct EncryptedPayloadV2 {
    v: u8,
    iv: String,
    tag: String,
    data: String,
}

fn derive_aes256_key(secret: &str) -> [u8; 32] {
    let digest = Sha256::digest(secret.as_bytes());
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

/// Encrypts `plaintext` into exact Node JSON `{ v: 2, iv, tag, data }` using SHA-256(key).
pub fn encrypt_secret(plaintext: &str, encryption_key: &str) -> Result<String, SecurityError> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let key = derive_aes256_key(encryption_key);
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| SecurityError::EncryptionFailed(e.to_string()))?;

    let mut iv_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv_bytes);
    let nonce = Nonce::from_slice(&iv_bytes);

    let ct_with_tag = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|e| SecurityError::EncryptionFailed(e.to_string()))?;

    if ct_with_tag.len() < 16 {
        return Err(SecurityError::EncryptionFailed("ciphertext too short".into()));
    }
    let split = ct_with_tag.len() - 16;
    let (ciphertext, tag) = ct_with_tag.split_at(split);

    let payload = EncryptedPayloadV2 {
        v: 2,
        iv: B64.encode(iv_bytes),
        tag: B64.encode(tag),
        data: B64.encode(ciphertext),
    };
    serde_json::to_string(&payload).map_err(|e| SecurityError::EncryptionFailed(e.to_string()))
}

#[derive(Debug, Clone)]
pub struct DecryptedSecret {
    pub plaintext: String,
    pub used_legacy_key: bool,
}

fn try_decrypt_with_key(payload: &EncryptedPayloadV2, key_secret: &str) -> Option<String> {
    let iv = B64.decode(&payload.iv).ok()?;
    let tag = B64.decode(&payload.tag).ok()?;
    let data = B64.decode(&payload.data).ok()?;
    if iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    let key = derive_aes256_key(key_secret);
    let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
    let nonce = Nonce::from_slice(&iv);
    let mut combined = Vec::with_capacity(data.len() + tag.len());
    combined.extend_from_slice(&data);
    combined.extend_from_slice(&tag);
    let plain = cipher.decrypt(nonce, combined.as_slice()).ok()?;
    String::from_utf8(plain).ok()
}

/// Decrypts Node `{ v: 2, iv, tag, data }` using primary key first, then legacy rotation keys.
pub fn decrypt_secret_with_migration(
    stored: &str,
    primary_key: &str,
    legacy_keys: &[String],
) -> Result<DecryptedSecret, SecurityError> {
    if stored.trim().is_empty() {
        return Err(SecurityError::DecryptionFailed("empty secret".into()));
    }
    if let Ok(payload) = serde_json::from_str::<EncryptedPayloadV2>(stored) {
        if let Some(pt) = try_decrypt_with_key(&payload, primary_key) {
            return Ok(DecryptedSecret {
                plaintext: pt,
                used_legacy_key: false,
            });
        }
        for lk in legacy_keys {
            if let Some(pt) = try_decrypt_with_key(&payload, lk) {
                return Ok(DecryptedSecret {
                    plaintext: pt,
                    used_legacy_key: true,
                });
            }
        }
        return Err(SecurityError::DecryptionFailed(
            "AES-256-GCM authentication failed with primary and legacy keys".into(),
        ));
    }

    Err(SecurityError::DecryptionFailed(
        "Unrecognized encrypted credential envelope".into(),
    ))
}

pub fn hash_token(raw_token: &str) -> String {
    hex::encode(Sha256::digest(raw_token.as_bytes()))
}

pub fn timing_safe_token_match(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    bool::from(ab.ct_eq(bb))
}

// ---------------------------------------------------------------------------
// Bcrypt & Password Policy (`src/security/passwordPolicy.js`)
// ---------------------------------------------------------------------------

pub fn hash_password(password: &str) -> Result<String, SecurityError> {
    Ok(bcrypt::hash(password, 12)?)
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    bcrypt::verify(password, hash).unwrap_or(false)
}

pub fn validate_password_strength(password: &str) -> Result<(), SecurityError> {
    if password.len() < 8 {
        return Err(SecurityError::WeakPassword(
            "Password must be at least 8 characters".into(),
        ));
    }
    if !password.chars().any(|c| c.is_ascii_uppercase()) {
        return Err(SecurityError::WeakPassword(
            "Password must contain at least one uppercase letter".into(),
        ));
    }
    if !password.chars().any(|c| c.is_ascii_digit()) {
        return Err(SecurityError::WeakPassword(
            "Password must contain at least one number".into(),
        ));
    }
    if !Regex::new(r"[^A-Za-z0-9\s]")
        .expect("regex")
        .is_match(password)
    {
        return Err(SecurityError::WeakPassword(
            "Password must contain at least one special character".into(),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// JWT Claims & Platform Admin Verification
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessClaims {
    pub id: String,
    pub email: String,
    #[serde(rename = "organizationId")]
    pub organization_id: Option<String>,
    pub exp: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefreshClaims {
    pub id: String,
    pub jti: String,
    pub exp: usize,
}

pub fn generate_access_token(
    user_id: &str,
    email: &str,
    organization_id: Option<&str>,
    jwt_secret: &str,
) -> Result<String, SecurityError> {
    let exp = (Utc::now() + Duration::hours(4)).timestamp() as usize;
    let claims = AccessClaims {
        id: user_id.to_string(),
        email: email.to_string(),
        organization_id: organization_id.map(str::to_string),
        exp,
    };
    Ok(encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(jwt_secret.as_bytes()),
    )?)
}

pub fn generate_refresh_token(user_id: &str, refresh_secret: &str) -> Result<String, SecurityError> {
    let exp = (Utc::now() + Duration::days(14)).timestamp() as usize;
    let mut jti_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut jti_bytes);
    let claims = RefreshClaims {
        id: user_id.to_string(),
        jti: hex::encode(jti_bytes),
        exp,
    };
    Ok(encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(refresh_secret.as_bytes()),
    )?)
}

pub fn verify_access_token(token: &str, jwt_secret: &str) -> Result<AccessClaims, SecurityError> {
    let data = decode::<AccessClaims>(
        token,
        &DecodingKey::from_secret(jwt_secret.as_bytes()),
        &Validation::new(Algorithm::HS256),
    )?;
    Ok(data.claims)
}

pub fn verify_refresh_token(
    token: &str,
    refresh_secret: &str,
) -> Result<RefreshClaims, SecurityError> {
    let data = decode::<RefreshClaims>(
        token,
        &DecodingKey::from_secret(refresh_secret.as_bytes()),
        &Validation::new(Algorithm::HS256),
    )?;
    Ok(data.claims)
}

pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

pub fn is_platform_admin_user(
    user_id: &str,
    user_email: &str,
    membership_role: &str,
    cfg: &RuntimeConfig,
) -> bool {
    if !matches!(membership_role, "owner" | "admin") {
        return false;
    }
    let norm = normalize_email(user_email);
    if norm == PRIMARY_PLATFORM_ADMIN_EMAIL {
        return true;
    }
    if let Some(cfg_email) = &cfg.admin_email {
        let ce = normalize_email(cfg_email);
        if !ce.is_empty() && ce != "developer@zytherion.ai" && !is_placeholder_secret(&ce) && norm == ce {
            return true;
        }
    }
    if let Some(cfg_uid) = &cfg.admin_user_id {
        if !cfg_uid.trim().is_empty() && user_id == cfg_uid.trim() {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Image Binary Magic-Byte Validation (`conversationRoutes.js`)
// ---------------------------------------------------------------------------

pub fn detect_image_magic_mime(buf: &[u8]) -> Option<&'static str> {
    if buf.len() >= 8
        && buf[0] == 0x89
        && buf[1] == 0x50
        && buf[2] == 0x4e
        && buf[3] == 0x47
        && buf[4] == 0x0d
        && buf[5] == 0x0a
        && buf[6] == 0x1a
        && buf[7] == 0x0a
    {
        return Some("image/png");
    }
    if buf.len() >= 3 && buf[0] == 0xff && buf[1] == 0xd8 && buf[2] == 0xff {
        return Some("image/jpeg");
    }
    if buf.len() >= 6 && (&buf[..6] == b"GIF87a" || &buf[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if buf.len() >= 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

pub fn validate_image_upload(
    filename: &str,
    declared_mime: &str,
    content_base64: &str,
) -> Result<(Vec<u8>, String), SecurityError> {
    let norm_mime = declared_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if norm_mime == "image/svg+xml" || filename.to_lowercase().ends_with(".svg") || filename.to_lowercase().ends_with(".svgz") {
        return Err(SecurityError::UnsafeUpload(
            "SVG image uploads are not permitted. Upload PNG, JPEG, WEBP, or GIF images.".into(),
        ));
    }
    if !matches!(
        norm_mime.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    ) {
        return Err(SecurityError::UnsafeUpload(format!(
            "Unsupported image type '{norm_mime}'"
        )));
    }
    let raw_b64 = if let Some(rest) = content_base64.trim().strip_prefix("data:") {
        let Some((hdr, body)) = rest.split_once(";base64,") else {
            return Err(SecurityError::UnsafeUpload("Malformed image data URL".into()));
        };
        if hdr.trim().to_lowercase() != norm_mime {
            return Err(SecurityError::UnsafeUpload(
                "Data URL MIME does not match declared mimeType".into(),
            ));
        }
        body
    } else {
        content_base64.trim()
    };

    let bytes = B64
        .decode(raw_b64.replace(char::is_whitespace, ""))
        .map_err(|_| SecurityError::UnsafeUpload("Invalid base64 image payload".into()))?;
    if bytes.is_empty() {
        return Err(SecurityError::UnsafeUpload("Image payload is empty".into()));
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(SecurityError::UnsafeUpload("Image exceeds 5MB limit".into()));
    }
    let Some(magic) = detect_image_magic_mime(&bytes) else {
        return Err(SecurityError::UnsafeUpload(
            "Image binary content does not match PNG, JPEG, WEBP, or GIF".into(),
        ));
    };
    if magic != norm_mime {
        return Err(SecurityError::UnsafeUpload(format!(
            "Spoofed MIME type: declared '{norm_mime}', detected '{magic}'"
        )));
    }
    let data_url = format!("data:{magic};base64,{}", B64.encode(&bytes));
    Ok((bytes, data_url))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmailVerifyClaims {
    pub email: String,
    pub exp: usize,
}

/// Generates a Node-compatible `{ email }` verification token (24h).
pub fn generate_email_verification_token(
    email: &str,
    jwt_secret: &str,
) -> Result<String, SecurityError> {
    let exp = (Utc::now() + Duration::hours(24)).timestamp() as usize;
    let claims = EmailVerifyClaims {
        email: normalize_email(email),
        exp,
    };
    Ok(encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(jwt_secret.as_bytes()),
    )?)
}

/// Verifies either `{ email }` verification JWTs (Node compat) or full `AccessClaims`.
pub fn verify_email_token_claims(token: &str, jwt_secret: &str) -> Result<String, SecurityError> {
    if let Ok(data) = decode::<EmailVerifyClaims>(
        token,
        &DecodingKey::from_secret(jwt_secret.as_bytes()),
        &Validation::new(Algorithm::HS256),
    ) {
        return Ok(normalize_email(&data.claims.email));
    }
    let access = verify_access_token(token, jwt_secret)?;
    Ok(normalize_email(&access.email))
}

/// Sanitizes an uploaded filename to safe ASCII characters, max 120 chars.
pub fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    let truncated: String = trimmed.chars().take(120).collect();
    if truncated.is_empty() {
        "upload.txt".into()
    } else {
        truncated
    }
}

/// Validates non-image text/code/data uploads: blocks SVG/PDF/binary extensions, enforces 5MB cap and UTF-8.
pub fn validate_text_upload(
    filename: &str,
    declared_mime: &str,
    text_content: Option<&str>,
    content_base64: Option<&str>,
) -> Result<(String, usize), SecurityError> {
    let safe_name = sanitize_filename(filename);
    let lower = safe_name.to_lowercase();
    let norm_mime = declared_mime
        .split(';')
        .next()
        .unwrap_or("text/plain")
        .trim()
        .to_lowercase();

    for forbidden_ext in [".svg", ".svgz", ".pdf", ".doc", ".docx", ".exe", ".dll", ".so", ".dylib", ".bin"] {
        if lower.ends_with(forbidden_ext) {
            return Err(SecurityError::UnsafeUpload(format!(
                "File extension '{forbidden_ext}' is not permitted."
            )));
        }
    }
    if norm_mime == "image/svg+xml" || norm_mime == "application/pdf" || norm_mime == "application/octet-stream" {
        return Err(SecurityError::UnsafeUpload(format!(
            "Unsupported MIME type '{norm_mime}'."
        )));
    }

    let text = if let Some(t) = text_content {
        if t.len() > MAX_ATTACHMENT_BYTES {
            return Err(SecurityError::UnsafeUpload("Attachment exceeds 5MB limit.".into()));
        }
        t.to_string()
    } else if let Some(b64) = content_base64 {
        let bytes = B64
            .decode(b64.trim().replace(char::is_whitespace, ""))
            .map_err(|_| SecurityError::UnsafeUpload("Invalid base64 text payload.".into()))?;
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(SecurityError::UnsafeUpload("Attachment exceeds 5MB limit.".into()));
        }
        String::from_utf8(bytes)
            .map_err(|_| SecurityError::UnsafeUpload("Binary content is not permitted for text attachments.".into()))?
    } else {
        return Err(SecurityError::UnsafeUpload("Attachment content is required.".into()));
    };

    let size = text.len();
    Ok((text, size))
}

fn is_prohibited_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64 // CGNAT 100.64.0.0/10
        }
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // Link-local fe80::/10
        }
    }
}

/// Validates outbound provider `baseUrl` against SSRF (scheme, hostname, IP literal, and DNS resolution).
pub fn validate_outbound_url(raw_url: &str) -> Result<String, SecurityError> {
    let trimmed = raw_url.trim();
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| SecurityError::UnsafeUpload("URL must include https:// or http:// scheme.".into()))?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return Err(SecurityError::UnsafeUpload("Only https:// or http:// URLs are permitted.".into()));
    }
    let host_port = rest.split('/').next().unwrap_or("").split('?').next().unwrap_or("");
    if host_port.is_empty() || host_port.contains('@') {
        return Err(SecurityError::UnsafeUpload("Invalid URL authority.".into()));
    }
    let (host, port) = if let Some(bracketed) = host_port.strip_prefix('[') {
        let (h, after) = bracketed
            .split_once(']')
            .ok_or_else(|| SecurityError::UnsafeUpload("Malformed IPv6 host.".into()))?;
        let p = after.strip_prefix(':').and_then(|s| s.parse::<u16>().ok()).unwrap_or(if scheme.eq_ignore_ascii_case("https") { 443 } else { 80 });
        (h, p)
    } else if let Some((h, p_str)) = host_port.rsplit_once(':') {
        let p = p_str.parse::<u16>().map_err(|_| SecurityError::UnsafeUpload("Invalid port.".into()))?;
        (h, p)
    } else {
        (host_port, if scheme.eq_ignore_ascii_case("https") { 443 } else { 80 })
    };

    let lower_host = host.to_lowercase();
    if lower_host == "localhost"
        || lower_host.ends_with(".localhost")
        || lower_host.ends_with(".local")
        || lower_host.ends_with(".internal")
        || lower_host == "metadata.google.internal"
    {
        return Err(SecurityError::UnsafeUpload("Prohibited internal hostname.".into()));
    }

    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_prohibited_ip(ip) {
            return Err(SecurityError::UnsafeUpload("Prohibited IP address range.".into()));
        }
        return Ok(trimmed.to_string());
    }

    use std::net::ToSocketAddrs;
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|_| SecurityError::UnsafeUpload("Unable to resolve provider hostname.".into()))?;
    let mut resolved_any = false;
    for addr in addrs {
        resolved_any = true;
        if is_prohibited_ip(addr.ip()) {
            return Err(SecurityError::UnsafeUpload("Hostname resolves to a prohibited IP range.".into()));
        }
    }
    if !resolved_any {
        return Err(SecurityError::UnsafeUpload("Hostname resolved to zero addresses.".into()));
    }
    Ok(trimmed.to_string())
}
