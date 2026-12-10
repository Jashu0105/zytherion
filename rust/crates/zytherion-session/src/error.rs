#![forbid(unsafe_code)]

use thiserror::Error;

/// Machine-readable session & persistence errors matching DeepSeek Harness contracts.
#[derive(Debug, Error)]
pub enum SessionError {
    #[error("session '{0}' already exists")]
    AlreadyExists(String),

    #[error("session '{0}' not found")]
    NotFound(String),

    #[error("unsupported session format version {0} (supported: 0..=4)")]
    UnsupportedFormat(u32),

    #[error("unsupported format migration path from v{0} to v{1}")]
    UnsupportedMigration(u32, u32),

    #[error("invalid session event at seq {seq}: {message}")]
    InvalidEvent { seq: u64, message: String },

    #[error("invalid session header: {0}")]
    InvalidHeader(String),

    #[error("unknown required session event type '{0}' without ignorable=true")]
    UnknownRequiredEventType(String),

    #[error("corrupted session log: {0}")]
    Corruption(String),

    #[error("session creation vetoed: {0}")]
    Vetoed(String),

    #[error("session I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("session serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}
