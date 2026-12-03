module.exports = {
  id: "attachment_reader",
  category: "file_processing",
  displayName: "Attachment Reader",
  description: "Read extracted text and image references from attachments owned by the active user and organization.",
  modelExposed: false,
  permissions: {
    agentFlag: "attachmentReader",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member", "viewer"],
    platformAdminOnly: false,
    riskLevel: "read_internal",
  },
  limits: {
    timeoutMs: 5000,
    maxResultChars: 16000,
    maxCallsPerTurn: 3,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      attachmentIds: {
        type: "array",
        maxItems: 10,
        description: "Scoped attachment IDs linked to the active turn",
      },
      maxCharsPerFile: {
        type: "integer",
        minimum: 100,
        maximum: 16000,
        description: "Maximum extracted characters per text file",
      },
    },
  },
  async execute(args, runtimeContext) {
    const ids = Array.isArray(args.attachmentIds) ? args.attachmentIds : [];
    const maxCharsPerFile = Number(args.maxCharsPerFile) || 16000;
    const findAttachment = runtimeContext?.services?.findScopedAttachment;
    if (typeof findAttachment !== "function") {
      return {
        ok: false,
        summary: "Scoped attachment service unavailable.",
        detail: "Scoped attachment service unavailable.",
      };
    }

    const images = [];
    const textSnippets = [];
    let processedCount = 0;

    for (const rawId of ids) {
      const att = await findAttachment(String(rawId));
      if (!att) continue;
      processedCount += 1;
      if (att.kind === "image" && att.imageDataUrl) {
        images.push({ filename: att.filename, dataUrl: att.imageDataUrl });
      } else if (att.extractedText) {
        textSnippets.push(
          `--- File: ${att.filename} (${att.mimeType}) ---\n${String(att.extractedText).slice(0, maxCharsPerFile)}`
        );
      }
    }

    return {
      ok: true,
      summary: `Processed ${processedCount} attachment(s)`,
      text: textSnippets.join("\n\n"),
      data: {
        images,
        processedCount,
      },
    };
  },
};
