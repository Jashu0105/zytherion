function sanitizeUpstreamMessage(msg, { maxLength = 400 } = {}) {
  if (!msg || typeof msg !== "string") return "";
  const scrubbed = msg
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{6,})\b/g, "[REDACTED]")
    .replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]");
  return maxLength > 0 ? scrubbed.slice(0, maxLength) : scrubbed;
}

class ProviderError extends Error {
  constructor({
    providerKey,
    code = "provider_error",
    providerErrorCode = null,
    statusCode = 502,
    httpStatus = null,
    recoverable = false,
    publicMessage = "The selected AI provider encountered an error.",
    sanitizedMessage = "",
    internalMessage = "",
  }) {
    super(internalMessage || sanitizedMessage || publicMessage);
    this.name = "ProviderError";
    this.providerKey = providerKey;
    this.code = code;
    this.providerErrorCode = providerErrorCode || code;
    this.statusCode = statusCode;
    this.httpStatus = httpStatus || statusCode;
    this.recoverable = recoverable;
    this.publicMessage = publicMessage;
    this.sanitizedMessage = sanitizeUpstreamMessage(
      sanitizedMessage || internalMessage || publicMessage
    );
    this.internalMessage = internalMessage || publicMessage;
  }

  toDiagnostics({ fallbackTriggered = false } = {}) {
    return {
      providerKey: this.providerKey,
      httpStatus: this.httpStatus,
      providerErrorCode: this.providerErrorCode,
      sanitizedMessage: this.sanitizedMessage,
      recoverable: this.recoverable,
      fallbackTriggered,
    };
  }
}

function isAbortError(err, signal = null) {
  if (signal?.aborted) return true;
  if (!err) return false;
  return (
    err.name === "AbortError" ||
    err.name === "CanceledError" ||
    err.code === "ERR_CANCELED" ||
    err.code === "request_aborted"
  );
}

function createAbortError(providerKey = "none", reason = null, signal = null) {
  const rawReason =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
      ? reason
      : signal?.reason instanceof Error
      ? signal.reason.message
      : typeof signal?.reason === "string"
      ? signal.reason
      : "Request cancelled by client";
  return new ProviderError({
    providerKey,
    code: "request_aborted",
    providerErrorCode: "request_aborted",
    statusCode: 499,
    httpStatus: 499,
    recoverable: false,
    publicMessage: "Request cancelled.",
    sanitizedMessage: sanitizeUpstreamMessage(rawReason),
    internalMessage: rawReason,
  });
}

function attachStreamAbort(streamObj, signal, providerKey, onCancel) {
  if (!signal) return () => {};
  const onAbort = () => {
    try {
      streamObj?.destroy?.();
    } catch {}
    onCancel(createAbortError(providerKey, signal.reason, signal));
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * Classifies an Axios or HTTP error from an upstream AI provider safely.
 */
function classifyHttpError(providerKey, err, signal = null) {
  if (isAbortError(err, signal)) {
    return createAbortError(providerKey, err, signal);
  }
  if (err instanceof ProviderError) return err;

  const status = err.response?.status || null;
  const errObj = err.response?.data?.error;
  const providerErrorCode =
    (errObj && (errObj.code || errObj.type)) ||
    err.response?.data?.code ||
    err.code ||
    null;
  const rawMessage =
    errObj?.message ||
    err.response?.data?.message ||
    err.message ||
    "Unknown provider error";
  const cleanMsg = sanitizeUpstreamMessage(rawMessage);

  if (
    err.code === "ECONNABORTED" ||
    err.code === "ETIMEDOUT" ||
    err.code === "ECONNREFUSED" ||
    err.code === "ENOTFOUND"
  ) {
    return new ProviderError({
      providerKey,
      code: "network_unreachable",
      providerErrorCode: err.code,
      statusCode: 503,
      httpStatus: 503,
      recoverable: true,
      publicMessage: `Provider '${providerKey}' is currently unreachable.`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status === 401 || status === 403) {
    return new ProviderError({
      providerKey,
      code: "authentication_failed",
      providerErrorCode: providerErrorCode || status,
      statusCode: 401,
      httpStatus: status,
      recoverable: true,
      publicMessage: `Authentication failed for provider '${providerKey}' (HTTP ${status}). Check server credentials.`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status === 402) {
    return new ProviderError({
      providerKey,
      code: "insufficient_credits",
      providerErrorCode: providerErrorCode || 402,
      statusCode: 402,
      httpStatus: 402,
      recoverable: true,
      publicMessage: `Provider '${providerKey}' rejected request due to credit or max_tokens limit (HTTP 402): ${cleanMsg}`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status === 404) {
    return new ProviderError({
      providerKey,
      code: "model_not_found",
      providerErrorCode: providerErrorCode || 404,
      statusCode: 404,
      httpStatus: 404,
      recoverable: true,
      publicMessage: `The requested model was not found on provider '${providerKey}' (HTTP 404).`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status === 429) {
    return new ProviderError({
      providerKey,
      code: "rate_limited",
      providerErrorCode: providerErrorCode || 429,
      statusCode: 429,
      httpStatus: 429,
      recoverable: true,
      publicMessage: `Provider '${providerKey}' is rate-limited or out of quota (HTTP 429).`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status >= 500) {
    return new ProviderError({
      providerKey,
      code: "upstream_unavailable",
      providerErrorCode: providerErrorCode || status,
      statusCode: 503,
      httpStatus: status,
      recoverable: true,
      publicMessage: `Provider '${providerKey}' returned a temporary server error (HTTP ${status}).`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  if (status === 400 || status === 422) {
    return new ProviderError({
      providerKey,
      code: "invalid_request",
      providerErrorCode: providerErrorCode || status,
      statusCode: 400,
      httpStatus: status,
      recoverable: false,
      publicMessage: `Request rejected by provider '${providerKey}' (HTTP ${status}): ${cleanMsg}`,
      sanitizedMessage: cleanMsg,
      internalMessage: rawMessage,
    });
  }

  return new ProviderError({
    providerKey,
    code: "provider_failure",
    providerErrorCode: providerErrorCode || status || "unknown",
    statusCode: status || 502,
    httpStatus: status || 502,
    recoverable: true,
    publicMessage: `Provider '${providerKey}' failed (HTTP ${status || "unknown"}): ${cleanMsg}`,
    sanitizedMessage: cleanMsg,
    internalMessage: rawMessage,
  });
}

class BaseProviderAdapter {
  constructor(providerKey, displayName) {
    this.providerKey = providerKey;
    this.displayName = displayName;
  }

  validateConfig({ apiKey }) {
    if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
      return { valid: false, reason: "Missing API key" };
    }
    return { valid: true };
  }

  async checkConnection() {
    throw new Error("checkConnection() not implemented");
  }

  async listRemoteModels() {
    return [];
  }

  validateCapabilities(modelMeta, request) {
    const caps = modelMeta?.capabilities || {};
    if (request.images?.length && !caps.vision) {
      throw new ProviderError({
        providerKey: this.providerKey,
        code: "unsupported_capability_vision",
        statusCode: 400,
        httpStatus: 400,
        recoverable: true,
        publicMessage: `Model '${modelMeta.displayName || modelMeta.modelIdentifier}' does not support image input.`,
      });
    }
    if (request.tools?.length && !caps.tools) {
      return { toolsSupported: false };
    }
    return { toolsSupported: Boolean(caps.tools) };
  }

  async generate() {
    throw new Error("generate() not implemented");
  }

  async stream() {
    throw new Error("stream() not implemented");
  }
}

module.exports = {
  BaseProviderAdapter,
  ProviderError,
  classifyHttpError,
  sanitizeUpstreamMessage,
  isAbortError,
  createAbortError,
  attachStreamAbort,
};
