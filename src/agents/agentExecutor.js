const { db } = require("../db/database");
const { executeInference, resolveTargetModels } = require("../providers/inferenceService");
const { getModelByIdentifier } = require("../providers/modelRegistry");
const { isAbortError, createAbortError } = require("../providers/baseAdapter");
const { listPermittedCapabilities } = require("../capabilities/registry");
const { executeCapability, logToolAuditEvent } = require("../capabilities/toolPipeline");
const {
  prepareCompactedHistory,
  estimateTokens,
  estimateMessagesTokens,
} = require("./contextCompactor");

const LIVE_QUERY_KEYWORDS = [
  "price",
  "stock",
  "today",
  "now",
  "weather",
  "news",
  "date",
  "current",
  "latest",
  "ceo",
  "release",
  "version",
  "2025",
  "2026",
];

function buildTemporalContext() {
  const now = new Date();
  const formattedDate = now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return `Current Date: ${formattedDate} (${now.toISOString().split("T")[0]}).`;
}

function shouldAutoWebSearch(userMessage, agent, includeWebSearchFlag) {
  if (!includeWebSearchFlag) return false;
  if (!agent?.toolPermissions?.webSearch) return false;
  const lower = userMessage.toLowerCase();
  if (agent.slug === "zytherion-research" && userMessage.length > 15) {
    return LIVE_QUERY_KEYWORDS.some((kw) => lower.includes(kw)) || /\b(what|who|when|compare|latest|recent)\b/i.test(lower);
  }
  return LIVE_QUERY_KEYWORDS.some((kw) => lower.includes(kw));
}

function buildTaskPlan({ agent, hasAttachments, hasProject, willSearchWeb }) {
  const plan = [];
  plan.push(`Configure ${agent.name} instructions and conversation context`);
  if (hasProject) {
    plan.push("Inject workspace project instructions and shared context");
  }
  if (hasAttachments) {
    plan.push("Parse attached files for grounded analysis");
  }
  if (willSearchWeb) {
    plan.push("Query live web search engines for current sources");
  }
  plan.push("Execute unified multi-provider inference and record usage");
  return plan;
}

/**
 * Executes an agent turn with visible task plan, tool activity tracking,
 * multi-step tool loop (when supported), streaming, and fallback reporting.
 */
async function executeAgentTurn({
  organizationId,
  organization = null,
  userId,
  userRole = "member",
  actorEmail = "system",
  isPlatformAdmin = false,
  ipAddress = null,
  conversation,
  agent,
  historyMessages = [],
  userMessage,
  attachments = [],
  requestedProviderKey = null,
  requestedModelId = null,
  selectionMode = "default",
  stream = false,
  signal = null,
  delegationDepth = 0,
  onEvent = null,
}) {
  const startedAt = Date.now();
  const toolsUsed = [];
  const turnState = { step: 0, callsByTool: new Map() };

  if (signal?.aborted) {
    throw createAbortError("none", signal.reason, signal);
  }

  const orgName =
    organization?.name ||
    (await db.repo("Organization").findById(String(organizationId)))?.name ||
    "Workspace";

  const orgSettings = await db.repo("OrganizationSettings").findOne({
    organizationId: String(organizationId),
  });

  const allowExternalWebSearch =
    orgSettings?.allowExternalWebSearch !== false &&
    conversation?.contextSettings?.includeWebSearch !== false;

  const effectiveOrgSettings = {
    ...(orgSettings || {}),
    allowExternalWebSearch,
  };

  const orgBlockedExternalSearch =
    orgSettings?.allowExternalWebSearch === false &&
    shouldAutoWebSearch(userMessage, agent, true);
  if (orgBlockedExternalSearch) {
    logToolAuditEvent({
      organizationId,
      userId,
      actorEmail,
      ipAddress,
      action: "tool.blocked_org_policy",
      toolName: "web_search",
      summary: "Blocked live web_search because organization policy disables external web search.",
      metadata: { agentSlug: agent?.slug || null, conversationId: conversation ? String(conversation._id) : null },
    });
  }

  const willSearchWeb = shouldAutoWebSearch(userMessage, agent, allowExternalWebSearch);
  const baseToolCtx = {
    organizationId,
    userId,
    userRole,
    conversationId: conversation ? String(conversation._id) : null,
    projectId: conversation?.projectId || null,
    agent,
    orgSettings: effectiveOrgSettings,
    isPlatformAdmin,
    delegationDepth: Number(delegationDepth) || 0,
    actorEmail,
    ipAddress,
    signal,
    turnState,
    preloadedAttachments: attachments,
  };

  const projectResult =
    agent.contextSettings?.includeProjectContext !== false &&
    agent.toolPermissions?.projectContext !== false &&
    conversation?.projectId
      ? await executeCapability("project_context", { projectId: String(conversation.projectId) }, baseToolCtx)
      : null;

  const plan = buildTaskPlan({
    agent,
    hasAttachments: attachments.length > 0,
    hasProject: Boolean(projectResult?.ok),
    willSearchWeb,
  });

  if (agent.executionConfig?.showTaskPlan !== false) {
    onEvent?.("plan", {
      agentId: String(agent._id),
      agentName: agent.name,
      steps: plan,
    });
  }

  // 1. Project context capability
  let projectPromptBlock = "";
  if (projectResult?.ok && projectResult.text) {
    const t = projectResult.telemetry;
    const entry = { id: t.id, tool: t.id, status: t.status, durationMs: t.durationMs, summary: t.summary, detail: t.summary };
    toolsUsed.push(entry);
    onEvent?.("tool", entry);
    projectPromptBlock = `\n\n${projectResult.text}`;
  }

  // 2. Attachment reader capability
  const images = [];
  let attachmentTextBlock = "";
  if (attachments.length > 0 && agent.toolPermissions?.attachmentReader !== false) {
    const attResult = await executeCapability(
      "attachment_reader",
      { attachmentIds: attachments.map((a) => String(a._id || a.id)) },
      baseToolCtx
    );
    if (attResult.data?.images?.length) {
      images.push(...attResult.data.images);
    }
    if (attResult.text) {
      attachmentTextBlock = `\n\n[ATTACHED FILES]\n${attResult.text}`;
    }
    const t = attResult.telemetry;
    const entry = { id: t.id, tool: t.id, status: t.status, durationMs: t.durationMs, summary: t.summary, detail: t.summary };
    toolsUsed.push(entry);
    onEvent?.("tool", entry);
  }

  // 3. Proactive live web search capability when needed
  let liveSearchBlock = "";
  if (willSearchWeb) {
    if (signal?.aborted) {
      throw createAbortError("none", signal.reason, signal);
    }
    onEvent?.("tool", { tool: "web_search", status: "running", detail: "Searching live web sources..." });
    const searchRes = await executeCapability("web_search", { query: userMessage }, baseToolCtx);
    const t = searchRes.telemetry;
    const entry = {
      id: t.id,
      tool: t.id,
      status: searchRes.ok ? "completed" : "skipped",
      durationMs: t.durationMs,
      summary: t.summary,
      detail: t.summary,
    };
    toolsUsed.push(entry);
    onEvent?.("tool", entry);
    if (searchRes.ok && searchRes.text) {
      liveSearchBlock = `\n\n[LIVE WEB SEARCH RESULTS (${String(searchRes.engine || "web").toUpperCase()})]\n${searchRes.text}`;
    }
  }

  const systemPromptBase = [
    agent.systemInstructions,
    `\n[ORGANIZATION & TEMPORAL CONTEXT]\nOrganization: ${orgName}\n${buildTemporalContext()}`,
    projectPromptBlock,
    "Do not expose private chain-of-thought. Provide clear, direct, accurate answers.",
  ]
    .filter(Boolean)
    .join("\n");

  const maxHistory =
    conversation?.contextSettings?.maxHistoryMessages ??
    agent.contextSettings?.maxHistoryMessages ??
    16;

  const augmentedUserMessage = `${userMessage}${attachmentTextBlock}${liveSearchBlock}`;

  const toolDefs = listPermittedCapabilities({
    agentConfig: agent,
    orgSettings: effectiveOrgSettings,
    userRole,
    isPlatformAdmin,
  });

  const minimumTurnTokens =
    estimateTokens(systemPromptBase) +
    estimateTokens(augmentedUserMessage);

  // Resolve target model context window (including automatic routing mode) BEFORE compaction
  const targetContextWindow = await resolveCompactionContextWindow({
    organizationId,
    userId,
    requestedProviderKey,
    requestedModelId,
    selectionMode,
    agent,
    requiresVision: images.length > 0,
    requiresTools: toolDefs.length > 0,
    requiresReasoning: /reason|analy|proof|compare|architect|debug/i.test(userMessage || ""),
    estimatedPromptTokens: minimumTurnTokens,
    fallbackEnabled: conversation?.contextSettings?.fallbackEnabled !== false,
  });

  // Explicit opt-in gate for cross-conversation memory (strictly disabled by default)
  const userPrefs = userId
    ? await db.repo("UserPreferences").findOne({ userId: String(userId) })
    : null;
  const crossConversationMemoryAllowed = Boolean(userPrefs?.allowCrossConversationMemory === true);

  let compactionState;
  try {
    compactionState = await prepareCompactedHistory({
      conversation,
      historyMessages,
      systemPromptBase,
      userMessage: augmentedUserMessage,
      maxHistory,
      contextWindow: targetContextWindow,
      persistMetadataFn: conversation?._id
        ? async (nextMeta) => {
            try {
              await db.repo("Conversation").updateOne({ _id: conversation._id }, { metadata: nextMeta });
              conversation.metadata = nextMeta;
            } catch (metaErr) {
              console.warn("Compaction checkpoint persistence skipped:", metaErr.message);
            }
          }
        : null,
    });
  } catch (compactionErr) {
    console.warn("Context compaction fallback triggered:", compactionErr.message);
    compactionState = {
      compacted: false,
      compactionSummary: "",
      messagesForHistory: Array.isArray(historyMessages)
        ? historyMessages.slice(-Math.min(maxHistory, 6))
        : [],
      estimatedTokens: minimumTurnTokens,
    };
  }

  const systemPrompt = [
    systemPromptBase,
    compactionState.compactionSummary
      ? `\n[CONVERSATION_SUMMARY_CHECKPOINT]\n${compactionState.compactionSummary}`
      : "",
    crossConversationMemoryAllowed
      ? ""
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const trimmedHistory = compactionState.messagesForHistory.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  const messagesForModel = [
    ...trimmedHistory,
    { role: "user", content: augmentedUserMessage },
  ];

  const maxToolSteps = Math.min(agent.executionConfig?.maxToolSteps || 2, 4);

  let finalResult = null;
  let workingMessages = [...messagesForModel];
  let step = 0;

  while (step <= maxToolSteps) {
    turnState.step = step;
    if (signal?.aborted) {
      throw createAbortError("none", signal.reason, signal);
    }

    const isLastPossibleStep = step === maxToolSteps;
    const result = await executeInference({
      organizationId,
      userId,
      conversationId: conversation ? String(conversation._id) : null,
      agent,
      requestedProviderKey,
      requestedModelId,
      selectionMode,
      systemPrompt,
      messages: workingMessages,
      images: step === 0 ? images : [],
      tools: isLastPossibleStep ? [] : toolDefs,
      temperature: conversation?.contextSettings?.temperature ?? agent.contextSettings?.temperature ?? 0.6,
      maxTokens: agent.contextSettings?.maxTokens ?? 2048,
      stream: stream,
      fallbackEnabled: conversation?.contextSettings?.fallbackEnabled !== false,
      signal,
      isPlatformAdmin,
      onDelta: (delta) => onEvent?.("delta", { text: delta }),
      onFallback: (info) => onEvent?.("fallback", info),
    });

    if (result.toolCalls?.length && !isLastPossibleStep) {
      workingMessages.push({
        role: "assistant",
        content: result.content || "",
        tool_calls: result.toolCalls,
      });

      for (const tc of result.toolCalls) {
        if (signal?.aborted) {
          throw createAbortError(result.providerKey || "none", signal.reason, signal);
        }

        const fnName = tc.function?.name;
        const rawArgs = tc.function?.arguments;

        onEvent?.("tool", { tool: fnName, status: "running", detail: `Executing ${fnName}...` });
        let toolOut;
        try {
          toolOut = await executeCapability(fnName, rawArgs, baseToolCtx);
        } catch (toolErr) {
          if (isAbortError(toolErr, signal)) {
            throw createAbortError(result.providerKey || "none", toolErr, signal);
          }
          toolOut = {
            ok: false,
            code: toolErr.code || "TOOL_EXECUTION_ERROR",
            error: toolErr.message || `Tool '${fnName}' failed during execution.`,
            summary: `Tool '${fnName}' failed during execution.`,
            telemetry: {
              id: String(fnName || "unknown"),
              status: "failed",
              durationMs: 0,
              summary: `Tool '${fnName}' failed during execution.`,
            },
          };
        }

        const t = toolOut.telemetry || {
          id: String(fnName || "unknown"),
          status: toolOut.ok ? "completed" : "failed",
          durationMs: 0,
          summary: toolOut.summary || toolOut.error || "",
        };
        const record = {
          id: t.id,
          tool: t.id,
          status: t.status,
          durationMs: t.durationMs,
          summary: t.summary,
          detail: t.summary,
        };
        toolsUsed.push(record);
        onEvent?.("tool", record);

        workingMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolOut.ok
            ? toolOut.text || toolOut.summary || ""
            : JSON.stringify({
                ok: false,
                code: toolOut.code || "TOOL_EXECUTION_FAILED",
                error: toolOut.error || toolOut.summary || "Tool execution failed.",
              }),
        });
      }
      step += 1;
      continue;
    }

    finalResult = result;
    break;
  }

  const durationMs = Date.now() - startedAt;
  const executionSummary = {
    plan,
    toolsUsed,
    status: "completed",
    durationMs,
  };

  return {
    ...finalResult,
    agentId: String(agent._id),
    agentName: agent.name,
    executionSummary,
  };
}

async function resolveCompactionContextWindow({
  organizationId,
  userId = null,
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
  try {
    const resolved = await resolveTargetModels({
      organizationId,
      userId,
      requestedProviderKey,
      requestedModelId,
      selectionMode,
      agent,
      requiresVision,
      requiresTools,
      requiresReasoning,
      estimatedPromptTokens,
      fallbackEnabled,
    });
    if (resolved?.primary?.contextWindow) {
      return Number(resolved.primary.contextWindow) || 128000;
    }
  } catch {
    // Fall through to direct lookup when catalog resolution is unavailable
  }

  try {
    const modelHintId =
      requestedModelId && requestedModelId !== "auto" ? requestedModelId : agent?.modelId || null;
    const modelHintProv =
      requestedModelId && requestedModelId !== "auto" ? requestedProviderKey : agent?.providerKey || null;
    if (modelHintId) {
      const targetModelMeta = await getModelByIdentifier(organizationId, modelHintId, modelHintProv);
      if (targetModelMeta?.contextWindow) {
        return Number(targetModelMeta.contextWindow) || 128000;
      }
    }
  } catch {
    // Keep safe 128k default context window
  }
  return 128000;
}

module.exports = {
  executeAgentTurn,
  resolveCompactionContextWindow,
};
