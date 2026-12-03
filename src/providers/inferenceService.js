const { db } = require("../db/database");
const { getProviderWithCredentials } = require("./providerRegistry");
const {
  listModels,
  getModelByIdentifier,
  selectAutomaticModel,
  recordModelPerf,
} = require("./modelRegistry");
const { ProviderError, isAbortError, createAbortError } = require("./baseAdapter");
const { recordUsage, computeEstimatedCost } = require("../services/usageService");

const NON_ADMIN_UNAVAILABLE_MSG =
  "The selected AI model is currently unavailable. Please try another model or contact your workspace administrator.";
const NON_ADMIN_FALLBACK_REASON =
  "Primary model unavailable; routed to an available alternative.";
const PROVIDER_CONFIG_ERROR_CODES = new Set([
  "model_unavailable",
  "provider_disabled",
  "missing_credentials",
  "authentication_failed",
  "insufficient_credits",
  "network_unreachable",
]);

function applyRoleSafeError(providerErr, isPlatformAdmin) {
  if (isPlatformAdmin || !providerErr || isAbortError(providerErr)) {
    return providerErr;
  }
  if (PROVIDER_CONFIG_ERROR_CODES.has(providerErr.code)) {
    return new ProviderError({
      providerKey: providerErr.providerKey,
      code: providerErr.code,
      providerErrorCode: providerErr.providerErrorCode,
      statusCode: providerErr.statusCode,
      httpStatus: providerErr.httpStatus,
      recoverable: providerErr.recoverable,
      publicMessage: NON_ADMIN_UNAVAILABLE_MSG,
      sanitizedMessage: providerErr.sanitizedMessage,
      internalMessage: providerErr.internalMessage || providerErr.publicMessage,
    });
  }
  return providerErr;
}

/**
 * Resolves the target primary model and optional fallback candidates for an inference request.
 */
async function resolveTargetModels({
  organizationId,
  userId,
  requestedProviderKey = null,
  requestedModelId = null,
  selectionMode = "default",
  agent = null,
  requiresVision = false,
  requiresTools = false,
  requiresReasoning = false,
  estimatedPromptTokens = 0,
  fallbackEnabled = true,
}) {
  const allModels = await listModels(organizationId, { includeUnavailable: true });
  const availableModels = allModels.filter(
    (m) => m.availabilityStatus === "available" || m.availabilityStatus === "unverified"
  );
  // Prefer verified-available models ahead of unverified models in fallback ordering
  availableModels.sort((a, b) => {
    if (a.availabilityStatus === b.availabilityStatus) return (a.sortOrder || 100) - (b.sortOrder || 100);
    return a.availabilityStatus === "available" ? -1 : 1;
  });

  const orgSettings = await db.repo("OrganizationSettings").findOne({
    organizationId: String(organizationId),
  });
  const userPrefs = userId
    ? await db.repo("UserPreferences").findOne({ userId: String(userId) })
    : null;

  let primary = null;
  const routingHints = {
    preferredCategory: agent?.category || "general",
    requiresVision,
    requiresTools,
    requiresReasoning,
    estimatedPromptTokens,
    preferLowCost: !requiresReasoning,
  };

  if (selectionMode === "auto" || requestedModelId === "auto") {
    primary = await selectAutomaticModel(organizationId, routingHints);
  } else if (requestedModelId) {
    primary = await getModelByIdentifier(
      organizationId,
      requestedModelId,
      requestedProviderKey
    );
  } else if (agent?.modelSelectionMode === "specific" && agent?.modelId) {
    primary = await getModelByIdentifier(
      organizationId,
      agent.modelId,
      agent.providerKey
    );
  } else if (agent?.modelSelectionMode === "auto") {
    primary = await selectAutomaticModel(organizationId, routingHints);
  } else if (userPrefs?.autoModelSelection) {
    primary = await selectAutomaticModel(organizationId, routingHints);
  } else if (userPrefs?.defaultModelId) {
    primary = await getModelByIdentifier(
      organizationId,
      userPrefs.defaultModelId,
      userPrefs.defaultProviderKey
    );
  }

  if (!primary && orgSettings?.defaultModelId) {
    primary = await getModelByIdentifier(
      organizationId,
      orgSettings.defaultModelId,
      orgSettings.defaultProviderKey
    );
  }

  if (!primary) {
    primary = availableModels.find((m) => m.isDefault) || availableModels[0] || allModels[0];
  }

  if (!primary) {
    throw new ProviderError({
      providerKey: "none",
      code: "no_models_configured",
      statusCode: 503,
      recoverable: false,
      publicMessage: "No AI models are configured in the registry.",
    });
  }

  // Build ordered fallback chain ONLY if fallback is enabled
  const candidates = [primary];
  const effectiveFallbackEnabled =
    fallbackEnabled !== false &&
    userPrefs?.fallbackEnabled !== false &&
    orgSettings?.fallbackEnabled !== false;

  if (effectiveFallbackEnabled) {
    const configuredChain = orgSettings?.fallbackChain || [];
    for (const item of configuredChain) {
      const candidate = availableModels.find(
        (m) =>
          m.modelIdentifier === item.modelId &&
          (!item.providerKey || m.providerKey === item.providerKey)
      );
      if (
        candidate &&
        !candidates.some(
          (c) =>
            c.providerKey === candidate.providerKey &&
            c.modelIdentifier === candidate.modelIdentifier
        )
      ) {
        candidates.push(candidate);
      }
    }
    // Also add other available models that satisfy capabilities if needed
    for (const m of availableModels) {
      if (requiresVision && !m.capabilities?.vision) continue;
      if (
        !candidates.some(
          (c) =>
            c.providerKey === m.providerKey && c.modelIdentifier === m.modelIdentifier
        )
      ) {
        candidates.push(m);
      }
    }
  }

  return {
    primary,
    candidates,
    fallbackEnabled: effectiveFallbackEnabled,
  };
}

/**
 * Executes unified inference (streaming or non-streaming) with capability validation,
 * recoverable failure detection, explicit fallback reporting, and usage recording.
 */
async function executeInference({
  organizationId,
  userId,
  conversationId = null,
  agent = null,
  requestedProviderKey = null,
  requestedModelId = null,
  selectionMode = "default",
  systemPrompt = "",
  messages = [],
  images = [],
  tools = [],
  temperature = 0.6,
  maxTokens = 1500,
  stream = false,
  fallbackEnabled = true,
  signal = null,
  isPlatformAdmin = false,
  onDelta = null,
  onFallback = null,
}) {
  if (signal?.aborted) {
    throw createAbortError("none", signal.reason, signal);
  }

  const estimatedPromptTokens = Math.ceil(
    (JSON.stringify(messages || []).length + String(systemPrompt || "").length) / 4
  );
  const lastUserContent =
    [...(messages || [])].reverse().find((m) => m?.role === "user")?.content || "";
  const hasExplicitDeepReasoningPrompt =
    typeof lastUserContent === "string" &&
    /\b(formal proof|mathematical proof|theorem|step-by-step derivation)\b/i.test(lastUserContent);
  const requiresReasoning =
    agent?.category === "reasoning" && hasExplicitDeepReasoningPrompt;

  const { primary, candidates, fallbackEnabled: allowFallback } =
    await resolveTargetModels({
      organizationId,
      userId,
      requestedProviderKey,
      requestedModelId,
      selectionMode,
      agent,
      requiresVision: images.length > 0,
      requiresTools: tools.length > 0,
      requiresReasoning,
      estimatedPromptTokens,
      fallbackEnabled,
    });

  let lastError = null;
  let emittedAnyDelta = false;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const isFallbackAttempt = i > 0;

    if (signal?.aborted) {
      throw createAbortError(candidate.providerKey, signal.reason, signal);
    }

    // If primary already streamed partial tokens to the client, do not silently splice a different model mid-sentence
    if (isFallbackAttempt && emittedAnyDelta) {
      break;
    }

    if (
      candidate.availabilityStatus === "unavailable" ||
      candidate.availabilityStatus === "disabled"
    ) {
      const internalMsg = `Model '${candidate.displayName}' is currently unavailable (${candidate.availabilityNote || candidate.providerStatus}).`;
      lastError = new ProviderError({
        providerKey: candidate.providerKey,
        code: "model_unavailable",
        statusCode: 503,
        recoverable: true,
        publicMessage: isPlatformAdmin ? internalMsg : NON_ADMIN_UNAVAILABLE_MSG,
        sanitizedMessage: internalMsg,
        internalMessage: internalMsg,
      });
      if (!allowFallback) throw lastError;
      continue;
    }

    const entry = await getProviderWithCredentials(organizationId, candidate.providerKey);
    if (!entry || !entry.adapter || !entry.doc.enabled) {
      const internalMsg = `Provider '${candidate.providerKey}' is disabled or unconfigured.`;
      lastError = new ProviderError({
        providerKey: candidate.providerKey,
        code: "provider_disabled",
        statusCode: 503,
        recoverable: true,
        publicMessage: isPlatformAdmin ? internalMsg : NON_ADMIN_UNAVAILABLE_MSG,
        sanitizedMessage: internalMsg,
        internalMessage: internalMsg,
      });
      if (!allowFallback) throw lastError;
      continue;
    }

    const { creds, adapter } = entry;
    const validation = adapter.validateConfig(creds);
    if (!validation.valid) {
      const internalMsg = `Provider '${candidate.providerKey}' has missing credentials.`;
      lastError = new ProviderError({
        providerKey: candidate.providerKey,
        code: "missing_credentials",
        statusCode: 503,
        recoverable: true,
        publicMessage: isPlatformAdmin ? internalMsg : NON_ADMIN_UNAVAILABLE_MSG,
        sanitizedMessage: internalMsg,
        internalMessage: internalMsg,
      });
      if (!allowFallback) throw lastError;
      continue;
    }

    let capCheck;
    try {
      capCheck = adapter.validateCapabilities(candidate, { images, tools });
    } catch (capErr) {
      lastError = applyRoleSafeError(capErr, isPlatformAdmin);
      if (!allowFallback || !capErr.recoverable) throw lastError;
      continue;
    }

    if (isFallbackAttempt && lastError) {
      onFallback?.({
        fromProviderKey: primary.providerKey,
        fromModelId: primary.modelIdentifier,
        fromModelName: primary.displayName,
        toProviderKey: candidate.providerKey,
        toModelId: candidate.modelIdentifier,
        toModelName: candidate.displayName,
        reason: isPlatformAdmin ? lastError.publicMessage : NON_ADMIN_FALLBACK_REASON,
        diagnostics:
          isPlatformAdmin && typeof lastError.toDiagnostics === "function"
            ? lastError.toDiagnostics({ fallbackTriggered: true })
            : null,
      });
    }

    const parsedMaxTokens = Number(maxTokens);
    const baseMaxTokens =
      Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0
        ? Math.floor(parsedMaxTokens)
        : 1500;
    const boundedMaxTokens =
      candidate.providerKey === "openrouter"
        ? Math.min(baseMaxTokens, 1500)
        : baseMaxTokens;

    const requestPayload = {
      modelIdentifier: candidate.modelIdentifier,
      systemPrompt,
      messages,
      images,
      tools,
      useTools: capCheck.toolsSupported && tools.length > 0,
      temperature,
      maxTokens: boundedMaxTokens,
      signal,
    };

    const startedAt = Date.now();
    try {
      const canStream = stream && candidate.capabilities?.streaming !== false;
      const result = canStream
        ? await adapter.stream(creds, requestPayload, (chunk) => {
            if (chunk.type === "delta" && chunk.text) {
              emittedAnyDelta = true;
              onDelta?.(chunk.text);
            }
          })
        : await adapter.generate(creds, requestPayload);

      if (stream && !canStream && result.content) {
        onDelta?.(result.content);
      }

      const latencyMs = Date.now() - startedAt;
      recordModelPerf(candidate.providerKey, candidate.modelIdentifier, { ok: true, latencyMs });
      const { estimatedCostUsd } = computeEstimatedCost(candidate, result.usage);

      await recordUsage({
        organizationId,
        userId,
        conversationId,
        agentId: agent?._id || agent?.id || null,
        providerKey: candidate.providerKey,
        modelId: candidate.modelIdentifier,
        requestedModelId: primary.modelIdentifier,
        fallbackUsed: isFallbackAttempt,
        usage: result.usage,
        modelMeta: candidate,
        latencyMs,
        status: isFallbackAttempt ? "fallback_success" : "success",
      });

      return {
        content: result.content,
        toolCalls: result.toolCalls || [],
        finishReason: result.finishReason,
        providerKey: candidate.providerKey,
        providerName: candidate.providerName || candidate.providerKey,
        modelId: candidate.modelIdentifier,
        modelName: candidate.displayName,
        requestedProviderKey: primary.providerKey,
        requestedModelId: primary.modelIdentifier,
        requestedModelName: primary.displayName,
        fallbackUsed: isFallbackAttempt,
        fallbackReason: isFallbackAttempt
          ? isPlatformAdmin
            ? lastError?.publicMessage || "Primary model failed"
            : NON_ADMIN_FALLBACK_REASON
          : null,
        usage: {
          ...result.usage,
          estimatedCostUsd,
          latencyMs,
        },
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      if (isAbortError(err, signal) || signal?.aborted) {
        const abortErr = createAbortError(candidate.providerKey, err, signal);
        await recordUsage({
          organizationId,
          userId,
          conversationId,
          agentId: agent?._id || agent?.id || null,
          providerKey: candidate.providerKey,
          modelId: candidate.modelIdentifier,
          requestedModelId: primary.modelIdentifier,
          fallbackUsed: isFallbackAttempt,
          usage: {},
          modelMeta: candidate,
          latencyMs,
          status: "error",
          errorCode: abortErr.code,
        });
        throw abortErr;
      }

      recordModelPerf(candidate.providerKey, candidate.modelIdentifier, { ok: false, latencyMs });

      const rawProviderErr =
        err instanceof ProviderError
          ? err
          : new ProviderError({
              providerKey: candidate.providerKey,
              code: "inference_error",
              statusCode: 502,
              recoverable: true,
              publicMessage: "Model inference failed.",
              internalMessage: err.message,
            });
      const providerErr = applyRoleSafeError(rawProviderErr, isPlatformAdmin);

      await recordUsage({
        organizationId,
        userId,
        conversationId,
        agentId: agent?._id || agent?.id || null,
        providerKey: candidate.providerKey,
        modelId: candidate.modelIdentifier,
        requestedModelId: primary.modelIdentifier,
        fallbackUsed: isFallbackAttempt,
        usage: {},
        modelMeta: candidate,
        latencyMs,
        status: "error",
        errorCode: providerErr.code,
      });

      lastError = providerErr;
      if (!allowFallback || !providerErr.recoverable || emittedAnyDelta) {
        throw providerErr;
      }
    }
  }

  throw (
    lastError ||
    new ProviderError({
      providerKey: primary.providerKey,
      code: "all_providers_failed",
      statusCode: 503,
      recoverable: false,
      publicMessage: "No configured AI model could complete the request.",
    })
  );
}

module.exports = {
  resolveTargetModels,
  executeInference,
};
