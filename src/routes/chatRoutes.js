const express = require("express");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
  chatLimiter,
} = require("../security/auth");
const { ensureOrganizationAgents } = require("../agents/defaultAgents");
const { executeAgentTurn } = require("../agents/agentExecutor");

const router = express.Router();

async function prepareChatExecution(req) {
  const {
    message,
    conversationId = null,
    agentId = null,
    agentSlug = null,
    providerKey = null,
    modelId = null,
    selectionMode = null,
    attachmentIds = [],
    regenerate = false,
    experienceMode = "personal",
    projectId = null,
  } = req.body;

  const userId = String(req.user.id);
  const organizationId = req.organizationId;

  if (!regenerate) {
    if (!message || typeof message !== "string" || !message.trim()) {
      const err = new Error("Valid non-empty message is required.");
      err.statusCode = 400;
      throw err;
    }
    if (message.length > 12000) {
      const err = new Error("Message too long (max 12000 characters).");
      err.statusCode = 400;
      throw err;
    }
  }

  let conversation = null;
  if (conversationId) {
    conversation = await db.repo("Conversation").findOne({
      _id: String(conversationId),
      organizationId,
      userId,
    });
    if (!conversation) {
      const err = new Error("Conversation not found.");
      err.statusCode = 404;
      throw err;
    }
  } else {
    const titleText = (message || "New Conversation").trim();
    conversation = await db.repo("Conversation").create({
      organizationId,
      userId,
      projectId: projectId || null,
      title: titleText.length > 48 ? `${titleText.slice(0, 45)}...` : titleText,
      experienceMode: ["personal", "business"].includes(experienceMode) ? experienceMode : "personal",
      selectedProviderKey: providerKey,
      selectedModelId: modelId,
      modelSelectionMode: selectionMode || (modelId ? "specific" : "default"),
      selectedAgentId: agentId || null,
      contextSettings: {
        maxHistoryMessages: 16,
        temperature: 0.6,
        includeWebSearch: true,
        fallbackEnabled: true,
      },
      pinned: false,
      archived: false,
      messageCount: 0,
      lastMessageAt: new Date().toISOString(),
    });
  }

  const agents = await ensureOrganizationAgents(organizationId, userId);
  let agent =
    agents.find((a) => agentId && String(a._id) === String(agentId)) ||
    agents.find((a) => agentSlug && a.slug === agentSlug) ||
    agents.find((a) => conversation.selectedAgentId && String(a._id) === String(conversation.selectedAgentId)) ||
    agents.find((a) => a.slug === "zytherion-core") ||
    agents[0];

  let existingMessages = await db.repo("Message").find(
    { conversationId: String(conversation._id), organizationId },
    { sort: { createdAt: 1 } }
  );

  let effectiveUserText = message ? message.trim() : "";
  let userMessageDoc = null;

  if (regenerate) {
    // Remove trailing assistant messages if regenerating
    while (
      existingMessages.length > 0 &&
      existingMessages[existingMessages.length - 1].role === "assistant"
    ) {
      const last = existingMessages.pop();
      await db.repo("Message").deleteOne({ _id: last._id });
    }
    const lastUser = [...existingMessages].reverse().find((m) => m.role === "user");
    if (!lastUser) {
      const err = new Error("No user prompt available to regenerate.");
      err.statusCode = 400;
      throw err;
    }
    effectiveUserText = lastUser.content;
    userMessageDoc = lastUser;
    // Exclude the last user message from historyMessages because executeAgentTurn appends current userMessage
    existingMessages = existingMessages.slice(0, -1);
  } else {
    // Persist user message immediately (unless the same exact edited message was just updated via PATCH)
    const convAttachments = [];
    if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
      for (const attId of attachmentIds) {
        const att = await db.repo("FileAttachment").findOne({
          _id: String(attId),
          organizationId,
          userId,
        });
        if (att) convAttachments.push(att);
      }
    }

    userMessageDoc = await db.repo("Message").create({
      organizationId,
      conversationId: String(conversation._id),
      userId,
      role: "user",
      content: effectiveUserText,
      attachments: convAttachments.map((a) => ({
        attachmentId: String(a._id),
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        kind: a.kind,
      })),
    });

    if (conversation.messageCount === 0 && conversation.title === "New Conversation") {
      const autoTitle =
        effectiveUserText.length > 48
          ? `${effectiveUserText.slice(0, 45)}...`
          : effectiveUserText;
      await db.repo("Conversation").updateOne(
        { _id: conversation._id },
        { title: autoTitle }
      );
      conversation.title = autoTitle;
    }
  }

  // Load any attachments linked to this user turn
  const attachmentRefs = userMessageDoc?.attachments || [];
  const loadedAttachments = [];
  for (const ref of attachmentRefs) {
    const doc = await db.repo("FileAttachment").findOne({
      _id: String(ref.attachmentId),
      organizationId,
    });
    if (doc) loadedAttachments.push(doc);
  }

  const effectiveProviderKey =
    providerKey !== undefined && providerKey !== null
      ? providerKey
      : conversation.selectedProviderKey;
  const effectiveModelId =
    modelId !== undefined && modelId !== null ? modelId : conversation.selectedModelId;
  const effectiveSelectionMode =
    selectionMode ||
    (effectiveModelId === "auto"
      ? "auto"
      : effectiveModelId
      ? "specific"
      : conversation.modelSelectionMode || "default");

  return {
    userId,
    organizationId,
    organization: req.org || null,
    userRole: req.membership?.role || "member",
    actorEmail: req.authUser?.email || req.user?.email || "unknown",
    isPlatformAdmin: Boolean(req.isPlatformAdmin),
    ipAddress: req.ip || null,
    conversation,
    agent,
    existingMessages,
    userMessageDoc,
    effectiveUserText,
    loadedAttachments,
    effectiveProviderKey,
    effectiveModelId,
    effectiveSelectionMode,
  };
}

async function persistAssistantMessage({
  organizationId,
  userId,
  conversation,
  result,
  messageCount,
}) {
  const assistantMsg = await db.repo("Message").create({
    organizationId,
    conversationId: String(conversation._id),
    userId,
    role: "assistant",
    content: result.content,
    providerKey: result.providerKey,
    modelId: result.modelId,
    requestedModelId: result.requestedModelId,
    fallbackUsed: Boolean(result.fallbackUsed),
    fallbackReason: result.fallbackReason || null,
    agentId: result.agentId,
    agentName: result.agentName,
    executionSummary: result.executionSummary,
    usage: result.usage,
  });

  await db.repo("Conversation").updateOne(
    { _id: conversation._id },
    {
      selectedProviderKey: result.providerKey,
      selectedModelId: result.modelId,
      selectedAgentId: result.agentId,
      messageCount,
      lastMessageAt: new Date().toISOString(),
    }
  );

  return assistantMsg;
}

router.post(
  "/api/chat/stream",
  chatLimiter,
  authenticateToken,
  attachOrganizationContext,
  async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClose);

    const sendEvent = (event, data) => {
      if (res.writableEnded || abortController.signal.aborted) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const ctx = await prepareChatExecution(req);
      sendEvent("meta", {
        conversationId: String(ctx.conversation._id),
        conversationTitle: ctx.conversation.title,
        userMessageId: String(ctx.userMessageDoc._id),
        agentId: String(ctx.agent._id),
        agentName: ctx.agent.name,
      });

      const result = await executeAgentTurn({
        organizationId: ctx.organizationId,
        organization: ctx.organization,
        userId: ctx.userId,
        userRole: ctx.userRole,
        actorEmail: ctx.actorEmail,
        isPlatformAdmin: ctx.isPlatformAdmin,
        ipAddress: ctx.ipAddress,
        conversation: ctx.conversation,
        agent: ctx.agent,
        historyMessages: ctx.existingMessages,
        userMessage: ctx.effectiveUserText,
        attachments: ctx.loadedAttachments,
        requestedProviderKey: ctx.effectiveProviderKey,
        requestedModelId: ctx.effectiveModelId,
        selectionMode: ctx.effectiveSelectionMode,
        stream: true,
        signal: abortController.signal,
        onEvent: sendEvent,
      });

      if (abortController.signal.aborted) {
        return;
      }

      const assistantMsg = await persistAssistantMessage({
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        conversation: ctx.conversation,
        result,
        messageCount: ctx.existingMessages.length + 2,
      });

      sendEvent("done", {
        conversationId: String(ctx.conversation._id),
        conversationTitle: ctx.conversation.title,
        message: { ...assistantMsg, id: String(assistantMsg._id) },
        providerKey: result.providerKey,
        providerName: result.providerName,
        modelId: result.modelId,
        modelName: result.modelName,
        requestedProviderKey: result.requestedProviderKey,
        requestedModelId: result.requestedModelId,
        fallbackUsed: result.fallbackUsed,
        fallbackReason: result.fallbackReason,
        executionSummary: result.executionSummary,
        usage: result.usage,
      });
      if (!res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      const status = err.statusCode || 500;
      const isPlatformAdmin = Boolean(req.isPlatformAdmin);
      const safeMessage =
        err.publicMessage ||
        (isPlatformAdmin ? err.message : null) ||
        "Unable to complete inference.";
      const diagnostics =
        isPlatformAdmin && typeof err.toDiagnostics === "function"
          ? err.toDiagnostics({ fallbackTriggered: false })
          : null;
      sendEvent("error", {
        statusCode: status,
        message: safeMessage,
        code: err.code || "chat_error",
        diagnostics,
      });
      if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off("close", onClose);
    }
  }
);

async function handleJsonChat(req, res) {
  try {
    const ctx = await prepareChatExecution(req);
    const result = await executeAgentTurn({
      organizationId: ctx.organizationId,
      organization: ctx.organization,
      userId: ctx.userId,
      userRole: ctx.userRole,
      actorEmail: ctx.actorEmail,
      isPlatformAdmin: ctx.isPlatformAdmin,
      ipAddress: ctx.ipAddress,
      conversation: ctx.conversation,
      agent: ctx.agent,
      historyMessages: ctx.existingMessages,
      userMessage: ctx.effectiveUserText,
      attachments: ctx.loadedAttachments,
      requestedProviderKey: ctx.effectiveProviderKey,
      requestedModelId: ctx.effectiveModelId,
      selectionMode: ctx.effectiveSelectionMode,
      stream: false,
    });

    const assistantMsg = await persistAssistantMessage({
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      conversation: ctx.conversation,
      result,
      messageCount: ctx.existingMessages.length + 2,
    });

    res.json({
      reply: result.content,
      botReply: result.content,
      message: result.content,
      conversationId: String(ctx.conversation._id),
      conversationTitle: ctx.conversation.title,
      assistantMessage: { ...assistantMsg, id: String(assistantMsg._id) },
      providerKey: result.providerKey,
      providerName: result.providerName,
      modelId: result.modelId,
      modelName: result.modelName,
      requestedProviderKey: result.requestedProviderKey,
      requestedModelId: result.requestedModelId,
      fallbackUsed: result.fallbackUsed,
      fallbackReason: result.fallbackReason,
      executionSummary: result.executionSummary,
      usage: result.usage,
    });
  } catch (err) {
    const status = err.statusCode || 500;
    const isPlatformAdmin = Boolean(req.isPlatformAdmin);
    const safeMessage =
      err.publicMessage ||
      (isPlatformAdmin ? err.message : null) ||
      "Failed to process message.";
    const diagnostics =
      isPlatformAdmin && typeof err.toDiagnostics === "function"
        ? err.toDiagnostics({ fallbackTriggered: false })
        : null;
    res.status(status).json({
      message: safeMessage,
      code: err.code || "chat_error",
      diagnostics,
    });
  }
}

router.post("/api/chat", chatLimiter, authenticateToken, attachOrganizationContext, handleJsonChat);
router.post("/chat", chatLimiter, authenticateToken, attachOrganizationContext, handleJsonChat);

module.exports = router;
