#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};
use async_trait::async_trait;
use serde_json::{json, Value};

use crate::error::SessionError;
use crate::types::{SessionEvent, SessionHeader, SessionId, SessionSeq, SESSION_FORMAT_VERSION};

#[derive(Debug, Clone)]
pub struct LoadedSessionArtifact {
    pub header: SessionHeader,
    pub events: Vec<SessionEvent>,
    pub migrated_from_version: Option<u32>,
}

/// Abstract durable storage backend (`session/event` + `session/flush` consumers).
#[async_trait]
pub trait SessionPersistence: Send + Sync {
    async fn save(&self, header: &SessionHeader, events: &[SessionEvent]) -> Result<(), SessionError>;
    async fn load(&self, id: &SessionId) -> Result<LoadedSessionArtifact, SessionError>;
    async fn delete(&self, id: &SessionId) -> Result<bool, SessionError>;
    async fn list(&self) -> Result<Vec<SessionId>, SessionError>;
}

/// Atomic JSONL session file persistence matching `packages/session/session-persistence-jsonl`
/// plus deterministic adjacent format migration `v0 -> v1 -> v2 -> v3 -> v4`.
#[derive(Debug, Clone)]
pub struct JsonlSessionPersistence {
    root_dir: PathBuf,
}

impl JsonlSessionPersistence {
    pub fn new(root_dir: impl AsRef<Path>) -> Self {
        Self {
            root_dir: root_dir.as_ref().to_path_buf(),
        }
    }

    fn session_file(&self, id: &SessionId) -> Result<PathBuf, SessionError> {
        // Guard against path traversal in session identifiers
        let clean = id.0.trim();
        if clean.is_empty() || clean.contains('/') || clean.contains('\\') || clean.contains("..") {
            return Err(SessionError::InvalidHeader(format!(
                "unsafe session id '{}'",
                id.0
            )));
        }
        Ok(self.root_dir.join(format!("{clean}.jsonl")))
    }
}

#[async_trait]
impl SessionPersistence for JsonlSessionPersistence {
    async fn save(&self, header: &SessionHeader, events: &[SessionEvent]) -> Result<(), SessionError> {
        if header.version != SESSION_FORMAT_VERSION {
            return Err(SessionError::UnsupportedFormat(header.version));
        }
        tokio::fs::create_dir_all(&self.root_dir).await?;
        let target = self.session_file(&header.id)?;
        let tmp = target.with_extension(format!("jsonl.tmp.{}", uuid::Uuid::new_v4()));

        let mut buf = String::new();
        buf.push_str(&serde_json::to_string(header)?);
        buf.push('\n');
        for ev in events {
            buf.push_str(&serde_json::to_string(ev)?);
            buf.push('\n');
        }

        tokio::fs::write(&tmp, buf.as_bytes()).await?;
        tokio::fs::rename(&tmp, &target).await?;
        Ok(())
    }

    async fn load(&self, id: &SessionId) -> Result<LoadedSessionArtifact, SessionError> {
        let target = self.session_file(id)?;
        if !target.exists() {
            return Err(SessionError::NotFound(id.0.clone()));
        }
        let raw = tokio::fs::read_to_string(&target).await?;
        parse_and_migrate_jsonl(&raw, &id.0)
    }

    async fn delete(&self, id: &SessionId) -> Result<bool, SessionError> {
        let target = self.session_file(id)?;
        if !target.exists() {
            return Ok(false);
        }
        tokio::fs::remove_file(target).await?;
        Ok(true)
    }

    async fn list(&self) -> Result<Vec<SessionId>, SessionError> {
        if !self.root_dir.exists() {
            return Ok(Vec::new());
        }
        let mut dir = tokio::fs::read_dir(&self.root_dir).await?;
        let mut ids = Vec::new();
        while let Some(entry) = dir.next_entry().await? {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    ids.push(SessionId(stem.to_string()));
                }
            }
        }
        Ok(ids)
    }
}

/// Decode a JSONL artifact and run adjacent schema migrations `v0 -> v1 -> v2 -> v3 -> v4`.
pub fn parse_and_migrate_jsonl(raw: &str, expected_id: &str) -> Result<LoadedSessionArtifact, SessionError> {
    let mut lines = raw.lines().filter(|l| !l.trim().is_empty());
    let header_line = lines
        .next()
        .ok_or_else(|| SessionError::Corruption("empty JSONL session log".into()))?;
    let mut header_val: Value = serde_json::from_str(header_line)?;
    let orig_version = header_val
        .get("version")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32)
        .unwrap_or(0);

    if orig_version > SESSION_FORMAT_VERSION {
        return Err(SessionError::UnsupportedFormat(orig_version));
    }

    let mut raw_events: Vec<Value> = Vec::new();
    for line in lines {
        raw_events.push(serde_json::from_str(line)?);
    }

    // Apply adjacent migrations cleanly in exact step sequence
    let mut cur_version = orig_version;
    while cur_version < SESSION_FORMAT_VERSION {
        match cur_version {
            0 => {
                migrate_v0_to_v1(&mut header_val, &mut raw_events, expected_id)?;
                cur_version = 1;
            }
            1 => {
                migrate_v1_to_v2(&mut header_val, &mut raw_events)?;
                cur_version = 2;
            }
            2 => {
                migrate_v2_to_v3(&mut header_val, &mut raw_events)?;
                cur_version = 3;
            }
            3 => {
                migrate_v3_to_v4(&mut header_val, &mut raw_events)?;
                cur_version = 4;
            }
            other => return Err(SessionError::UnsupportedMigration(other, SESSION_FORMAT_VERSION)),
        }
    }

    let header: SessionHeader = serde_json::from_value(header_val)
        .map_err(|e| SessionError::InvalidHeader(e.to_string()))?;
    if header.id.0 != expected_id {
        return Err(SessionError::InvalidHeader(format!(
            "header id '{}' != requested '{}'",
            header.id.0, expected_id
        )));
    }

    let mut events = Vec::with_capacity(raw_events.len());
    for (idx, rv) in raw_events.into_iter().enumerate() {
        let mut ev: SessionEvent = serde_json::from_value(rv)?;
        if ev.seq.0 != idx as u64 {
            ev.seq = SessionSeq(idx as u64);
        }
        events.push(ev);
    }

    Ok(LoadedSessionArtifact {
        header,
        events,
        migrated_from_version: (orig_version != SESSION_FORMAT_VERSION).then_some(orig_version),
    })
}

fn migrate_v0_to_v1(header: &mut Value, _events: &mut [Value], expected_id: &str) -> Result<(), SessionError> {
    let obj = header
        .as_object_mut()
        .ok_or_else(|| SessionError::InvalidHeader("v0 header not object".into()))?;
    obj.insert("version".into(), json!(1));
    obj.entry("id").or_insert_with(|| json!(expected_id));
    obj.entry("createdAt").or_insert_with(|| json!(0));
    obj.entry("isSeeded").or_insert_with(|| json!(false));
    Ok(())
}

fn migrate_v1_to_v2(header: &mut Value, events: &mut [Value]) -> Result<(), SessionError> {
    if let Some(obj) = header.as_object_mut() {
        obj.insert("version".into(), json!(2));
        // Retire legacy seedLength field if present
        obj.remove("seedLength");
    }
    for (idx, ev) in events.iter_mut().enumerate() {
        if let Some(obj) = ev.as_object_mut() {
            obj.entry("seq").or_insert_with(|| json!(idx as u64));
        }
    }
    Ok(())
}

fn migrate_v2_to_v3(header: &mut Value, events: &mut [Value]) -> Result<(), SessionError> {
    if let Some(obj) = header.as_object_mut() {
        obj.insert("version".into(), json!(3));
    }
    for ev in events.iter_mut() {
        if let Some(obj) = ev.as_object_mut() {
            if let Some(ev_type) = obj.get("type").and_then(|t| t.as_str()).map(str::to_string) {
                if matches!(
                    ev_type.as_str(),
                    "user/message" | "assistant/message" | "system/message" | "tool/result"
                ) && !obj.contains_key("surfaceOp")
                {
                    obj.insert("surfaceOp".into(), json!("append"));
                }
            }
        }
    }
    Ok(())
}

fn migrate_v3_to_v4(header: &mut Value, events: &mut [Value]) -> Result<(), SessionError> {
    if let Some(obj) = header.as_object_mut() {
        obj.insert("version".into(), json!(4));
    }
    // Native V4 framing ensures tool/result messages carry role="tool" and explicit source
    for ev in events.iter_mut() {
        if let Some(obj) = ev.as_object_mut() {
            if obj.get("type").and_then(|t| t.as_str()) == Some("tool/result") {
                if let Some(msg) = obj
                    .get_mut("data")
                    .and_then(|d| d.get_mut("message"))
                    .and_then(|m| m.as_object_mut())
                {
                    msg.insert("role".into(), json!("tool"));
                }
            }
        }
    }
    Ok(())
}
