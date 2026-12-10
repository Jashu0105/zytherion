#![forbid(unsafe_code)]

use thiserror::Error;

/// Machine-readable Cordis kernel errors mirroring DeepSeek Harness `CordisError`.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum KernelError {
    #[error("missing required service '{service}' for plugin '{plugin}'")]
    MissingDependency { plugin: String, service: String },

    #[error("service '{0}' is currently unavailable in this scope")]
    ServiceUnavailable(String),

    #[error("service '{0}' is already provided in this isolated scope")]
    DuplicateService(String),

    #[error("plugin '{plugin}' config validation failed: {message}")]
    ValidationError { plugin: String, message: String },

    #[error("plugin '{0}' failed during startup: {1}")]
    PluginStartupFailed(String, String),

    #[error("fiber '{0}' has already been disposed and cannot restart")]
    FiberDisposed(u64),

    #[error("invalid patch composition: {0}")]
    InvalidPatch(String),

    #[error("cycle detected in scope/service graph: {0}")]
    CycleDetected(String),

    #[error("event listener error on '{event}': {message}")]
    EventFailure { event: String, message: String },
}
