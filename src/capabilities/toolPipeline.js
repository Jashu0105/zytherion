const { db } = require("../db/database");
const { getUsageSummary } = require("../services/usageService");
const { recordAuditLog } = require("../security/auth");
const {
  sanitizeUpstreamMessage,
  isAbortError,
  createAbortError,
} = require("../providers/baseAdapter");
const { getCapability, checkCapabilityPermission } = require("./registry");

const MAX_TOOL_STEPS_CAP = 4;
const MAX_HARD_TIMEOUT_MS = 12000;
const MAX_SUMMARY_CHARS = 200;

function compactSummary(text, fallback = "Completed") {
  const clean = sanitizeUpstreamMessage(String(text || fallback).replace(/\s+/g, " ").trim(), {
    maxLength: MAX_SUMMARY_CHARS,
  });
  return clean || fallback;
}

function logToolAuditEvent({
  organizationId,
  userId,
  actorEmail = "system",
  ipAddress = null,
  action,
  toolName,
  summary,
  metadata = {},
}) {
  if (!organizationId) return;
  try {
    void recordAuditLog({
      organizationId,
      actorUserId: userId,
      actorEmail,
      action,
      resourceType: "agent_tool",
      resourceId: toolName,
      summary: compactSummary(summary, `Tool event: ${action}`),
      metadata,
      ipAddress,
    });
  } catch (err) {
    console.warn("Tool audit log skipped:", err.message);
  }
}

function validateFieldType(key, value, rule) {
  switch (rule.type) {
    case "string": {
      if (typeof value !== "string") return `Parameter '${key}' must be a string.`;
      if (typeof rule.minLength === "number" && value.length < rule.minLength) {
        return `Parameter '${key}' must be at least ${rule.minLength} character(s).`;
      }
      if (typeof rule.maxLength === "number" && value.length > rule.maxLength) {
        return `Parameter '${key}' exceeds max length of ${rule.maxLength}.`;
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
        return `Parameter '${key}' must be one of: ${rule.enum.join(", ")}.`;
      }
      return null;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `Parameter '${key}' must be a finite number.`;
      }
      if (rule.type === "integer" && !Number.isInteger(value)) {
        return `Parameter '${key}' must be an integer.`;
      }
      if (typeof rule.minimum === "number" && value < rule.minimum) {
        return `Parameter '${key}' must be >= ${rule.minimum}.`;
      }
      if (typeof rule.maximum === "number" && value > rule.maximum) {
        return `Parameter '${key}' must be <= ${rule.maximum}.`;
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
        return `Parameter '${key}' must be one of: ${rule.enum.join(", ")}.`;
      }
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : `Parameter '${key}' must be a boolean.`;
    case "array":
      if (!Array.isArray(value)) return `Parameter '${key}' must be an array.`;
      if (typeof rule.maxItems === "number" && value.length > rule.maxItems) {
        return `Parameter '${key}' exceeds maximum of ${rule.maxItems} items.`;
      }
      return null;
    case "object":
      return value && typeof value === "object" && !Array.isArray(value)
        ? null
        : `Parameter '${key}' must be an object.`;
    default:
      return null;
  }
}

function parseAndValidateArgs(rawArgs, inputSchema = {}) {
  let parsed = rawArgs;
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      parsed = {};
    } else {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return {
          valid: false,
          code: "INVALID_TOOL_ARGS",
          error: "Malformed JSON arguments supplied to tool.",
        };
      }
    }
  } else if (rawArgs === undefined) {
    parsed = {};
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      valid: false,
      code: "INVALID_TOOL_ARGS",
      error: "Tool arguments must be a JSON object.",
    };
  }

  const props = inputSchema.properties || {};
  const required = inputSchema.required || [];

  if (inputSchema.additionalProperties === false) {
    const allowedKeys = new Set(Object.keys(props));
    for (const key of Object.keys(parsed)) {
      if (!allowedKeys.has(key)) {
        return {
          valid: false,
          code: "INVALID_TOOL_ARGS",
          error: `Unexpected parameter '${key}' is not allowed.`,
        };
      }
    }
  }

  for (const reqKey of required) {
    if (parsed[reqKey] === undefined || parsed[reqKey] === null) {
      return {
        valid: false,
        code: "INVALID_TOOL_ARGS",
        error: `Missing required parameter '${reqKey}'.`,
      };
    }
  }

  for (const [key, val] of Object.entries(parsed)) {
    if (val === undefined) continue;
    const rule = props[key];
    if (!rule) continue;
    const err = validateFieldType(key, val, rule);
    if (err) {
      return { valid: false, code: "INVALID_TOOL_ARGS", error: err };
    }
  }

  return { valid: true, args: parsed };
}

function runWithTimeoutAndSignal(fn, timeoutMs, parentSignal) {
  const scopedController = new AbortController();
  let timer = null;
  let onParentAbort = null;
  let timedOut = false;

  if (parentSignal?.aborted) {
    const abortErr = createAbortError("none", parentSignal.reason, parentSignal);
    scopedController.abort(abortErr);
    return Promise.reject(abortErr);
  }

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Tool execution timed out after ${timeoutMs}ms.`);
      err.code = "TOOL_TIMEOUT";
      scopedController.abort(err);
      reject(err);
    }, timeoutMs);
  });

  const execPromise = Promise.resolve()
    .then(() => fn(scopedController.signal))
    .catch((err) => {
      if (timedOut && err?.code !== "TOOL_TIMEOUT") {
        const timeoutErr = new Error(`Tool execution timed out after ${timeoutMs}ms.`);
        timeoutErr.code = "TOOL_TIMEOUT";
        throw timeoutErr;
      }
      throw err;
    });

  const races = [execPromise, timeoutPromise];

  if (parentSignal) {
    const abortPromise = new Promise((_, reject) => {
      onParentAbort = () => {
        const abortErr = createAbortError("none", parentSignal.reason, parentSignal);
        scopedController.abort(abortErr);
        reject(abortErr);
      };
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    });
    races.push(abortPromise);
  }

  return Promise.race(races).finally(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener("abort", onParentAbort);
      onParentAbort = null;
    }
  });
}

function buildScopedServices({ organizationId, userId, userRole, preloadedAttachments = null }) {
  const preloadedMap = new Map();
  if (Array.isArray(preloadedAttachments)) {
    for (const att of preloadedAttachments) {
      if (
        att &&
        String(att.organizationId) === String(organizationId) &&
        String(att.userId) === String(userId)
      ) {
        preloadedMap.set(String(att._id || att.id), att);
      }
    }
  }

  return {
    async findScopedAttachment(attachmentId) {
      const idStr = String(attachmentId);
      if (preloadedMap.has(idStr)) {
        return preloadedMap.get(idStr);
      }
      return db.repo("FileAttachment").findOne({
        _id: idStr,
        organizationId: String(organizationId),
        userId: String(userId),
      });
    },

    async findScopedProject(projectId) {
      const proj = await db.repo("Project").findOne({
        _id: String(projectId),
        organizationId: String(organizationId),
      });
      if (!proj) return null;
      if (proj.experienceMode === "personal" && proj.ownerUserId && String(proj.ownerUserId) !== String(userId)) {
        return null;
      }
      return proj;
    },

    async getScopedUsageSummary({ days = 30 } = {}) {
      const scopeFilter = !["owner", "admin"].includes(userRole || "member")
        ? { userId: String(userId) }
        : {};
      return getUsageSummary(organizationId, { days, ...scopeFilter });
    },
  };
}

function sanitizeAndBoundOutput(rawResult, plugin) {
  const maxChars = Math.max(100, Number(plugin.limits?.maxResultChars) || 10000);
  const rawText = typeof rawResult?.text === "string" ? rawResult.text : "";

  let cleanText = rawText
    ? sanitizeUpstreamMessage(rawText, { maxLength: 0 })
    : "";

  if (cleanText.length > maxChars) {
    const suffix = "\n[TRUNCATED]";
    const sliceLimit = Math.max(0, maxChars - suffix.length);
    cleanText = `${cleanText.slice(0, sliceLimit)}${suffix}`;
  }

  if (cleanText && plugin.permissions?.riskLevel === "read_external") {
    cleanText = `[EXTERNAL_UNTRUSTED_DATA]\n${cleanText}\n[/EXTERNAL_UNTRUSTED_DATA]`;
  }

  return {
    text: cleanText,
    summary: compactSummary(
      rawResult?.summary || rawResult?.detail || (rawResult?.ok ? "Completed" : "Failed"),
      rawResult?.ok ? "Completed" : "Failed"
    ),
  };
}

async function executeCapability(id, rawArgs, context = {}) {
  const startedAt = Date.now();
  const {
    organizationId,
    userId,
    conversationId = null,
    projectId = null,
    agent = null,
    orgSettings = null,
    userRole = "member",
    isPlatformAdmin = false,
    actorEmail = "system",
    ipAddress = null,
    signal = null,
    turnState = null,
    preloadedAttachments = null,
  } = context;

  if (signal?.aborted) {
    throw createAbortError("none", signal.reason, signal);
  }

  const buildFailure = (code, errorMsg, { blockedBy = null, auditAction = null } = {}) => {
    const durationMs = Date.now() - startedAt;
    const summary = compactSummary(errorMsg, "Failed");
    if (auditAction) {
      logToolAuditEvent({
        organizationId,
        userId,
        actorEmail,
        ipAddress,
        action: auditAction,
        toolName: String(id || "unknown"),
        summary,
        metadata: { code, blockedBy, conversationId },
      });
    }
    return {
      ok: false,
      code,
      ...(blockedBy ? { blockedBy } : {}),
      error: errorMsg,
      detail: errorMsg,
      summary,
      text: "",
      telemetry: { id: String(id || "unknown"), status: "failed", durationMs, summary },
    };
  };

  // 1. Pre-execute: Lookup
  const plugin = getCapability(id);
  if (!plugin) {
    return buildFailure("UNKNOWN_TOOL", `Unknown tool '${id}'.`, {
      auditAction: "tool.execution_failed",
    });
  }

  // 2. Pre-execute: Monotonic org policy & agent/role guards
  const perm = checkCapabilityPermission(plugin, {
    agentConfig: agent,
    orgSettings,
    userRole,
    isPlatformAdmin,
  });
  if (!perm.allowed) {
    const auditAction =
      perm.blockedBy === "org_policy"
        ? "tool.blocked_org_policy"
        : "tool.blocked_permission";
    return buildFailure(perm.code, perm.reason, {
      blockedBy: perm.blockedBy,
      auditAction,
    });
  }

  // 3. Pre-execute: Per-turn call caps & global ceiling
  if (turnState) {
    if (!turnState.callsByTool) turnState.callsByTool = new Map();
    const countForTool = turnState.callsByTool.get(plugin.id) || 0;
    const maxPerTurn = plugin.limits?.maxCallsPerTurn || 3;
    if (countForTool >= maxPerTurn) {
      return buildFailure(
        "TOOL_CALL_LIMIT",
        `Tool '${plugin.id}' exceeded per-turn limit (${maxPerTurn}).`,
        { auditAction: "tool.execution_failed" }
      );
    }
    const maxStepCap = Math.min(Number(agent?.executionConfig?.maxToolSteps) || 2, MAX_TOOL_STEPS_CAP);
    if (typeof turnState.step === "number" && turnState.step >= maxStepCap) {
      return buildFailure(
        "TOOL_STEP_LIMIT",
        `Tool execution step limit (${maxStepCap}) reached.`,
        { auditAction: "tool.execution_failed" }
      );
    }
    turnState.callsByTool.set(plugin.id, countForTool + 1);
  }

  // 4. Pre-execute: Input JSON Schema validation
  const validation = parseAndValidateArgs(rawArgs, plugin.inputSchema);
  if (!validation.valid) {
    return buildFailure(validation.code, validation.error, {
      auditAction: "tool.invalid_args",
    });
  }

  // 5. Bounded execution (isolated runtimeContext, timeoutMs <= 12000, AbortSignal)
  const runtimeContext = {
    organizationId: organizationId ? String(organizationId) : null,
    userId: userId ? String(userId) : null,
    conversationId: conversationId ? String(conversationId) : null,
    projectId: projectId ? String(projectId) : null,
    agentId: agent ? String(agent._id || agent.id || "") : null,
    delegationDepth: Number(context.delegationDepth) || 0,
    isPlatformAdmin: Boolean(isPlatformAdmin),
    signal,
    services: buildScopedServices({
      organizationId,
      userId,
      userRole,
      preloadedAttachments,
    }),
  };

  const timeoutMs = Math.min(Number(plugin.limits?.timeoutMs) || 10000, MAX_HARD_TIMEOUT_MS);

  let rawResult;
  try {
    rawResult = await runWithTimeoutAndSignal(
      (scopedSignal) =>
        plugin.execute(validation.args, {
          ...runtimeContext,
          signal: scopedSignal,
        }),
      timeoutMs,
      signal
    );
  } catch (err) {
    if (err?.code !== "TOOL_TIMEOUT" && isAbortError(err, signal)) {
      throw createAbortError("none", err, signal);
    }
    return buildFailure(
      err.code || "TOOL_EXECUTION_ERROR",
      err.message || `Tool '${plugin.id}' failed during execution.`,
      { auditAction: "tool.execution_failed" }
    );
  }

  // 6. Post-execute sanitization, truncation, boundary wrapping & compact telemetry
  const durationMs = Date.now() - startedAt;
  const ok = Boolean(rawResult && rawResult.ok);
  const { text, summary } = sanitizeAndBoundOutput(rawResult || {}, plugin);

  if (!ok) {
    logToolAuditEvent({
      organizationId,
      userId,
      actorEmail,
      ipAddress,
      action: "tool.execution_failed",
      toolName: plugin.id,
      summary,
      metadata: { conversationId },
    });
  }

  return {
    ...rawResult,
    ok,
    ...(ok ? {} : { code: rawResult?.code || "TOOL_EXECUTION_FAILED", error: rawResult?.detail || summary }),
    text,
    summary,
    telemetry: {
      id: plugin.id,
      status: ok ? "completed" : "failed",
      durationMs,
      summary,
    },
  };
}

module.exports = {
  executeCapability,
  runWithTimeoutAndSignal,
  parseAndValidateArgs,
  sanitizeAndBoundOutput,
  logToolAuditEvent,
  compactSummary,
};
