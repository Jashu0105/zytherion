#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const NON_ADMIN_UNAVAILABLE_MSG: &str =
    "The selected AI model is currently unavailable. Please try another model or contact your workspace administrator.";
pub const NON_ADMIN_FALLBACK_REASON: &str =
    "Primary model unavailable; routed to an available alternative.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderErrorCode {
    ModelUnavailable,
    ProviderDisabled,
    MissingCredentials,
    AuthenticationFailed,
    InsufficientCredits,
    RateLimited,
    NetworkUnreachable,
    InvalidRequest,
    Timeout,
    Cancelled,
    InvalidPreparedCall,
    ProviderProtocol,
    UpstreamError,
}

impl ProviderErrorCode {
    pub fn is_config_or_credit_sensitive(&self) -> bool {
        matches!(
            self,
            Self::ModelUnavailable
                | Self::ProviderDisabled
                | Self::MissingCredentials
                | Self::AuthenticationFailed
                | Self::InsufficientCredits
                | Self::NetworkUnreachable
        )
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::RateLimited | Self::Timeout | Self::NetworkUnreachable | Self::UpstreamError
        )
    }
}

#[derive(Debug, Error, Clone)]
#[error("[{provider_key}/{code:?}] {public_message}")]
pub struct LlmError {
    pub provider_key: String,
    pub code: ProviderErrorCode,
    pub http_status: Option<u16>,
    pub recoverable: bool,
    pub public_message: String,
    pub internal_message: Option<String>,
}

impl LlmError {
    pub fn new(
        provider_key: impl Into<String>,
        code: ProviderErrorCode,
        public_message: impl Into<String>,
    ) -> Self {
        Self {
            provider_key: provider_key.into(),
            code,
            http_status: None,
            recoverable: code.is_retryable() || code == ProviderErrorCode::InsufficientCredits,
            public_message: public_message.into(),
            internal_message: None,
        }
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    pub fn with_internal(mut self, internal: impl Into<String>) -> Self {
        self.internal_message = Some(internal.into());
        self
    }

    /// Mask sensitive credential/credit errors for non-admin users matching `applyRoleSafeError`.
    pub fn apply_role_safe(&self, is_platform_admin: bool) -> Self {
        if is_platform_admin || self.code == ProviderErrorCode::Cancelled {
            return self.clone();
        }
        if self.code.is_config_or_credit_sensitive()
            || matches!(
                self.code,
                ProviderErrorCode::RateLimited
                    | ProviderErrorCode::Timeout
                    | ProviderErrorCode::InvalidRequest
                    | ProviderErrorCode::ProviderProtocol
                    | ProviderErrorCode::UpstreamError
            )
        {
            let mut copy = self.clone();
            copy.internal_message = Some(self.internal_message.clone().unwrap_or_else(|| self.public_message.clone()));
            copy.public_message = NON_ADMIN_UNAVAILABLE_MSG.to_string();
            return copy;
        }
        self.clone()
    }
}
