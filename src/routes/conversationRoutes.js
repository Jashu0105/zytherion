const express = require("express");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
} = require("../security/auth");

const router = express.Router();

router.use(authenticateToken, attachOrganizationContext);

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".js", ".ts", ".jsx", ".tsx",
  ".py", ".java", ".go", ".rs", ".c", ".cpp", ".h", ".css", ".html", ".xml", ".yaml",
  ".yml", ".sql", ".sh", ".env", ".log",
]);

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function normalizeStrictBase64(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function detectImageMagicMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6) {
    const gifSig = buf.subarray(0, 6).toString("ascii");
    if (gifSig === "GIF87a" || gifSig === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function detectAttachmentKind(filename, mimeType) {
  const lower = filename.toLowerCase();
  if (mimeType.startsWith("image/")) return "image";
  if (/\.(js|ts|jsx|tsx|py|java|go|rs|c|cpp|h|css|html|sql|sh)$/.test(lower)) return "code";
  if (/\.(json|csv|tsv|xml|yaml|yml)$/.test(lower)) return "data";
  if (/\.(pdf|doc|docx)$/.test(lower)) return "document";
  return "text";
}

router.get("/conversations", async (req, res) => {
  try {
    const { experienceMode, projectId, q } = req.query;
    const filter = {
      organizationId: req.organizationId,
      userId: String(req.user.id),
      archived: { $ne: true },
    };
    if (experienceMode && ["personal", "business"].includes(experienceMode)) {
      filter.experienceMode = experienceMode;
    }
    if (projectId) {
      filter.projectId = String(projectId);
    }

    let conversations = await db.repo("Conversation").find(filter, {
      sort: { lastMessageAt: -1 },
      limit: 100,
    });

    if (q && typeof q === "string" && q.trim()) {
      const needle = q.trim().toLowerCase();
      const matchingMsgs = await db.repo("Message").find({
        organizationId: req.organizationId,
        userId: String(req.user.id),
      });
      const convIdsWithMatchingText = new Set(
        matchingMsgs
          .filter((m) => (m.content || "").toLowerCase().includes(needle))
          .map((m) => String(m.conversationId))
      );
      conversations = conversations.filter(
        (c) =>
          (c.title || "").toLowerCase().includes(needle) ||
          convIdsWithMatchingText.has(String(c._id))
      );
    }

    // Sort pinned first, then by lastMessageAt desc
    conversations.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return new Date(b.lastMessageAt || b.createdAt) - new Date(a.lastMessageAt || a.createdAt);
    });

    res.json({
      conversations: conversations.map((c) => ({ ...c, id: String(c._id) })),
    });
  } catch (err) {
    console.error("List conversations error:", err.message);
    res.status(500).json({ message: "Failed to load conversations." });
  }
});

router.post("/conversations", async (req, res) => {
  try {
    const {
      title = "New Conversation",
      experienceMode = "personal",
      projectId = null,
      selectedProviderKey = null,
      selectedModelId = null,
      modelSelectionMode = "default",
      selectedAgentId = null,
      contextSettings = {},
    } = req.body;

    if (projectId) {
      const proj = await db.repo("Project").findOne({
        _id: String(projectId),
        organizationId: req.organizationId,
      });
      if (!proj) return res.status(404).json({ message: "Project not found in organization." });
    }

    const created = await db.repo("Conversation").create({
      organizationId: req.organizationId,
      userId: String(req.user.id),
      projectId: projectId ? String(projectId) : null,
      title: String(title).trim().slice(0, 120) || "New Conversation",
      experienceMode: ["personal", "business"].includes(experienceMode) ? experienceMode : "personal",
      selectedProviderKey,
      selectedModelId,
      modelSelectionMode,
      selectedAgentId,
      contextSettings: {
        maxHistoryMessages: Number(contextSettings.maxHistoryMessages) || 16,
        temperature: Number(contextSettings.temperature ?? 0.6),
        includeWebSearch: contextSettings.includeWebSearch !== false,
        fallbackEnabled: contextSettings.fallbackEnabled !== false,
      },
      pinned: false,
      archived: false,
      messageCount: 0,
      lastMessageAt: new Date().toISOString(),
      metadata: {},
    });

    res.status(201).json({ conversation: { ...created, id: String(created._id) } });
  } catch (err) {
    console.error("Create conversation error:", err.message);
    res.status(500).json({ message: "Failed to create conversation." });
  }
});

router.get("/conversations/:id", async (req, res) => {
  try {
    const conversation = await db.repo("Conversation").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
      userId: String(req.user.id),
    });
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });

    const messages = await db.repo("Message").find(
      { conversationId: String(conversation._id), organizationId: req.organizationId },
      { sort: { createdAt: 1 } }
    );
    const attachments = await db.repo("FileAttachment").find(
      { conversationId: String(conversation._id), organizationId: req.organizationId },
      { sort: { createdAt: -1 } }
    );

    res.json({
      conversation: { ...conversation, id: String(conversation._id) },
      messages: messages.map((m) => ({ ...m, id: String(m._id) })),
      attachments: attachments.map((a) => ({
        id: String(a._id),
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        kind: a.kind,
        createdAt: a.createdAt,
      })),
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load conversation." });
  }
});

router.patch("/conversations/:id", async (req, res) => {
  try {
    const existing = await db.repo("Conversation").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
      userId: String(req.user.id),
    });
    if (!existing) return res.status(404).json({ message: "Conversation not found." });

    const patch = {};
    if (typeof req.body.title === "string" && req.body.title.trim()) {
      patch.title = req.body.title.trim().slice(0, 120);
    }
    if (typeof req.body.pinned === "boolean") patch.pinned = req.body.pinned;
    if (typeof req.body.archived === "boolean") patch.archived = req.body.archived;
    if (req.body.projectId !== undefined) patch.projectId = req.body.projectId || null;
    if (req.body.selectedProviderKey !== undefined) patch.selectedProviderKey = req.body.selectedProviderKey;
    if (req.body.selectedModelId !== undefined) patch.selectedModelId = req.body.selectedModelId;
    if (req.body.modelSelectionMode !== undefined) patch.modelSelectionMode = req.body.modelSelectionMode;
    if (req.body.selectedAgentId !== undefined) patch.selectedAgentId = req.body.selectedAgentId;
    if (req.body.contextSettings) {
      patch.contextSettings = {
        ...(existing.contextSettings || {}),
        ...req.body.contextSettings,
      };
    }

    const updated = await db.repo("Conversation").findOneAndUpdate(
      { _id: existing._id, organizationId: req.organizationId },
      patch
    );
    res.json({ conversation: { ...updated, id: String(updated._id) } });
  } catch (err) {
    res.status(500).json({ message: "Failed to update conversation." });
  }
});

router.delete("/conversations/:id", async (req, res) => {
  try {
    const existing = await db.repo("Conversation").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
      userId: String(req.user.id),
    });
    if (!existing) return res.status(404).json({ message: "Conversation not found." });

    await db.repo("Message").deleteMany({
      conversationId: String(existing._id),
      organizationId: req.organizationId,
    });
    await db.repo("FileAttachment").deleteMany({
      conversationId: String(existing._id),
      organizationId: req.organizationId,
    });
    await db.repo("Conversation").deleteOne({
      _id: existing._id,
      organizationId: req.organizationId,
    });

    res.json({ message: "Conversation deleted." });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete conversation." });
  }
});

router.post("/conversations/:id/attachments", async (req, res) => {
  try {
    const conv = await db.repo("Conversation").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
      userId: String(req.user.id),
    });
    if (!conv) return res.status(404).json({ message: "Conversation not found." });

    const { filename, mimeType = "text/plain", contentBase64, textContent } = req.body;
    if (!filename || typeof filename !== "string") {
      return res.status(400).json({ message: "Filename is required." });
    }

    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
    const normalizedMime = String(mimeType || "text/plain").split(";")[0].trim().toLowerCase();
    const kind = detectAttachmentKind(safeName, normalizedMime);
    if (kind === "document" || normalizedMime === "application/pdf" || /\.pdf$/i.test(safeName)) {
      return res.status(400).json({
        message:
          "PDF and binary document extraction is not supported yet. Please upload text, markdown, code, JSON, CSV, or image files.",
      });
    }
    if (normalizedMime === "image/svg+xml" || /\.svgz?$/i.test(safeName)) {
      return res.status(400).json({
        message: "SVG image uploads are not permitted. Upload PNG, JPEG, WEBP, or GIF images.",
      });
    }

    let finalMimeType = normalizedMime;
    let sizeBytes = 0;
    let extractedText = "";
    let imageDataUrl = null;

    if (kind === "image") {
      if (typeof contentBase64 !== "string" || !contentBase64.trim()) {
        return res.status(400).json({ message: "Image content required." });
      }
      if (!ALLOWED_IMAGE_MIME_TYPES.has(normalizedMime)) {
        return res.status(400).json({
          message: `Unsupported image type '${normalizedMime}'. Allowed types: image/png, image/jpeg, image/webp, image/gif.`,
        });
      }

      let rawBase64 = contentBase64.trim();
      if (rawBase64.startsWith("data:")) {
        const match = rawBase64.match(/^data:([^;]+);base64,(.+)$/i);
        if (!match) {
          return res.status(400).json({ message: "Malformed image data URL." });
        }
        const dataUrlMime = match[1].trim().toLowerCase();
        if (!ALLOWED_IMAGE_MIME_TYPES.has(dataUrlMime) || dataUrlMime !== normalizedMime) {
          return res.status(400).json({
            message: "Image data URL MIME type is unsupported or does not match declared mimeType.",
          });
        }
        rawBase64 = match[2];
      }

      const strictB64 = normalizeStrictBase64(rawBase64);
      if (!strictB64) {
        return res.status(400).json({ message: "Invalid base64 encoding for image upload." });
      }

      const buf = Buffer.from(strictB64, "base64");
      sizeBytes = buf.length;
      if (sizeBytes === 0) {
        return res.status(400).json({ message: "Image payload is empty." });
      }
      if (sizeBytes > MAX_ATTACHMENT_BYTES) {
        return res.status(400).json({ message: "Image exceeds 5MB limit." });
      }

      const detectedMime = detectImageMagicMime(buf);
      if (!detectedMime || detectedMime !== normalizedMime) {
        return res.status(400).json({
          message: "Image binary content does not match an allowed image format (PNG, JPEG, WEBP, GIF).",
        });
      }
      finalMimeType = detectedMime;
      imageDataUrl = `data:${detectedMime};base64,${strictB64}`;
    } else {
      if (typeof textContent === "string") {
        extractedText = textContent.slice(0, 100000);
        sizeBytes = Buffer.byteLength(textContent, "utf8");
        if (sizeBytes > MAX_ATTACHMENT_BYTES) {
          return res.status(400).json({ message: "File exceeds 5MB limit." });
        }
      } else if (typeof contentBase64 === "string") {
        const rawBase64 = contentBase64.replace(/^data:[^;]+;base64,/, "");
        const strictB64 = normalizeStrictBase64(rawBase64);
        if (!strictB64) {
          return res.status(400).json({ message: "Invalid base64 file content." });
        }
        const buf = Buffer.from(strictB64, "base64");
        sizeBytes = buf.length;
        if (sizeBytes > MAX_ATTACHMENT_BYTES) {
          return res.status(400).json({ message: "File exceeds 5MB limit." });
        }
        if (buf.includes(0)) {
          return res.status(400).json({
            message: `Unsupported binary file '${safeName}'. Upload plain text, markdown, code, JSON, CSV, or image files.`,
          });
        }
        const ext = "." + (safeName.split(".").pop() || "").toLowerCase();
        if (TEXT_EXTENSIONS.has(ext) || normalizedMime.startsWith("text/") || normalizedMime === "application/json") {
          extractedText = buf.toString("utf8").slice(0, 100000);
        } else {
          return res.status(400).json({
            message: `Unsupported binary file '${safeName}'. Upload plain text, markdown, code, JSON, CSV, or image files.`,
          });
        }
      } else {
        return res.status(400).json({ message: "File content is required." });
      }
    }

    const attachment = await db.repo("FileAttachment").create({
      organizationId: req.organizationId,
      userId: String(req.user.id),
      conversationId: String(conv._id),
      projectId: conv.projectId || null,
      filename: safeName,
      mimeType: finalMimeType,
      sizeBytes,
      kind,
      extractedText,
      imageDataUrl,
    });

    res.status(201).json({
      attachment: {
        id: String(attachment._id),
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        kind: attachment.kind,
        hasExtractedText: Boolean(attachment.extractedText),
        createdAt: attachment.createdAt,
      },
    });
  } catch (err) {
    console.error("Attachment upload error:", err.message);
    res.status(500).json({ message: "Failed to process file attachment." });
  }
});

router.patch("/conversations/:id/messages/:messageId", async (req, res) => {
  try {
    const conv = await db.repo("Conversation").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
      userId: String(req.user.id),
    });
    if (!conv) return res.status(404).json({ message: "Conversation not found." });

    const { content } = req.body;
    if (!content || typeof content !== "string" || !content.trim()) {
      return res.status(400).json({ message: "Updated message content required." });
    }

    const messages = await db.repo("Message").find(
      { conversationId: String(conv._id), organizationId: req.organizationId },
      { sort: { createdAt: 1 } }
    );
    const idx = messages.findIndex((m) => String(m._id) === String(req.params.messageId));
    if (idx === -1) return res.status(404).json({ message: "Message not found." });

    const targetMsg = messages[idx];
    if (targetMsg.role !== "user") {
      return res.status(400).json({ message: "Only user messages can be edited." });
    }

    // Update target message and remove subsequent messages so conversation can be cleanly re-run from edited point
    await db.repo("Message").updateOne(
      { _id: targetMsg._id },
      { content: content.trim(), editedAt: new Date().toISOString() }
    );

    const toDelete = messages.slice(idx + 1);
    for (const m of toDelete) {
      await db.repo("Message").deleteOne({ _id: m._id });
    }

    await db.repo("Conversation").updateOne(
      { _id: conv._id },
      { messageCount: idx + 1, lastMessageAt: new Date().toISOString() }
    );

    res.json({
      message: "Message updated.",
      removedSubsequentCount: toDelete.length,
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to edit message." });
  }
});

module.exports = router;
