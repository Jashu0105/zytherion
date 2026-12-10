#![forbid(unsafe_code)]

//! DeepSeek Harness event-sourced session log, surface projection manager,
//! crash/fork tool recovery, and atomic JSONL persistence with v0->v4 migrations.

pub mod error;
pub mod persistence;
pub mod repair;
pub mod store;
pub mod surface;
pub mod types;

pub use error::SessionError;
pub use persistence::{parse_and_migrate_jsonl, JsonlSessionPersistence, LoadedSessionArtifact, SessionPersistence};
pub use repair::{build_fork_seed, interrupted_turn_closers, open_turn_closers, OpenTurnCloseCause, ToolCallRecovery, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN};
pub use store::{Session, SessionProjections, SessionStore, TurnBoundaryState};
pub use surface::{derive_event_message, derive_messages_from_events, validate_session_event_data, SessionMessageProjection, SessionSurface, SurfaceManager};
pub use types::{
    is_surface_eligible_type, known_session_event_types, CompactionRecord, EpochHeader, LlmMessage,
    MessageBlock, MessageRole, ModelSelection, SessionEvent, SessionEventInput, SessionHeader,
    SessionId, SessionOrigin, SessionSeq, SurfaceOp, ToolResultSource, TurnEndReason,
    SESSION_FORMAT_VERSION,
};
