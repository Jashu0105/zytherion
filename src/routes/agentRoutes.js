const express = require("express");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
  recordAuditLog,
} = require("../security/auth");
const { ensureOrganizationAgents } = require("../agents/defaultAgents");

const router = express.Router();

router.use(authenticateToken, attachOrganizationContext);

router.get("/agents", async (req, res) => {
  try {
    const agents = await ensureOrganizationAgents(req.organizationId, req.user.id);
    const { experienceMode } = req.query;
    const filtered = experienceMode
      ? agents.filter(
          (a) => a.experienceScope === "shared" || a.experienceScope === experienceMode
        )
      : agents;

    res.json({
      agents: filtered.map((a) => ({ ...a, id: String(a._id) })),
    });
  } catch (err) {
    console.error("Agents list error:", err.message);
    res.status(500).json({ message: "Failed to load agents." });
  }
});

const ALLOWED_TOOL_PERMISSION_KEYS = new Set([
  "webSearch",
  "attachmentReader",
  "projectContext",
  "workspaceMetrics",
  "specialistDelegation",
]);

function validateAndSanitizeToolPermissions(
  input,
  base = {},
  { allowDelegationGrant = false } = {}
) {
  if (input === undefined) {
    return { valid: true, value: undefined };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      valid: false,
      status: 400,
      message: "toolPermissions must be a plain object.",
    };
  }

  const sanitized = {
    webSearch: Boolean(base.webSearch),
    attachmentReader: base.attachmentReader !== false,
    projectContext: base.projectContext !== false,
    workspaceMetrics: Boolean(base.workspaceMetrics),
    ...(typeof base.specialistDelegation === "boolean"
      ? { specialistDelegation: base.specialistDelegation }
      : {}),
  };

  for (const [key, val] of Object.entries(input)) {
    if (!ALLOWED_TOOL_PERMISSION_KEYS.has(key)) {
      return {
        valid: false,
        status: 400,
        message: `Unsupported tool permission '${key}'.`,
      };
    }
    if (typeof val !== "boolean") {
      return {
        valid: false,
        status: 400,
        message: `toolPermissions.${key} must be a boolean.`,
      };
    }
    if (
      key === "specialistDelegation" &&
      val === true &&
      !allowDelegationGrant &&
      !base.specialistDelegation
    ) {
      return {
        valid: false,
        status: 403,
        message: "Only organization admins can grant specialistDelegation capability.",
      };
    }
    sanitized[key] = val;
  }

  return { valid: true, value: sanitized };
}

function canMutateCustomAgent(existing, req) {
  if (!req.membership || req.membership.role === "viewer") return false;
  const isOrgAdmin = ["owner", "admin"].includes(req.membership.role);
  if (!existing.ownerUserId) return isOrgAdmin;
  const isCreator = String(existing.ownerUserId) === String(req.user.id);
  return isCreator || isOrgAdmin;
}

router.post("/agents", async (req, res) => {
  try {
    if (req.membership?.role === "viewer") {
      return res.status(403).json({ message: "Viewers cannot create custom agents." });
    }
    const orgSettings = await db.repo("OrganizationSettings").findOne({
      organizationId: req.organizationId,
    });
    if (orgSettings && orgSettings.allowCustomAgents === false && req.membership.role !== "owner") {
      return res.status(403).json({ message: "Custom agent creation is disabled by organization policy." });
    }

    const {
      name,
      description = "",
      category = "general",
      experienceScope = "personal",
      systemInstructions,
      providerKey = null,
      modelId = null,
      modelSelectionMode = "default",
      capabilities = ["general"],
      toolPermissions,
      contextSettings = {},
      executionConfig = {},
    } = req.body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ message: "Agent name is required." });
    }
    if (!systemInstructions || typeof systemInstructions !== "string" || !systemInstructions.trim()) {
      return res.status(400).json({ message: "System instructions are required." });
    }

    const isOrgAdmin = ["owner", "admin"].includes(req.membership?.role);
    const permCheck = validateAndSanitizeToolPermissions(
      toolPermissions === undefined ? {} : toolPermissions,
      {},
      { allowDelegationGrant: isOrgAdmin || Boolean(req.isPlatformAdmin) }
    );
    if (!permCheck.valid) {
      return res.status(permCheck.status).json({ message: permCheck.message });
    }

    const slugBase = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "custom-agent";
    const slug = `${slugBase}-${Date.now().toString(36)}`;

    const created = await db.repo("AgentConfiguration").create({
      organizationId: req.organizationId,
      ownerUserId: String(req.user.id),
      slug,
      name: name.trim().slice(0, 80),
      description: String(description).slice(0, 300),
      category,
      experienceScope: ["personal", "business", "shared"].includes(experienceScope)
        ? experienceScope
        : "personal",
      isBuiltIn: false,
      isEditable: true,
      systemInstructions: systemInstructions.trim().slice(0, 8000),
      providerKey: providerKey || null,
      modelId: modelId || null,
      modelSelectionMode: ["specific", "default", "auto"].includes(modelSelectionMode)
        ? modelSelectionMode
        : "default",
      capabilities: Array.isArray(capabilities) ? capabilities.slice(0, 8) : ["general"],
      toolPermissions: permCheck.value,
      contextSettings: {
        maxHistoryMessages: Math.min(40, Math.max(2, Number(contextSettings.maxHistoryMessages) || 16)),
        temperature: Math.min(1.5, Math.max(0, Number(contextSettings.temperature ?? 0.6))),
        maxTokens: Math.min(8192, Math.max(256, Number(contextSettings.maxTokens) || 2048)),
        includeProjectContext: contextSettings.includeProjectContext !== false,
      },
      executionConfig: {
        allowTools: executionConfig.allowTools !== false,
        maxToolSteps: Math.min(4, Math.max(1, Number(executionConfig.maxToolSteps) || 2)),
        showTaskPlan: executionConfig.showTaskPlan !== false,
      },
      enabled: true,
    });

    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "agent.created",
      resourceType: "agent",
      resourceId: created._id,
      summary: `Created custom agent '${created.name}' (${created.experienceScope}).`,
      ipAddress: req.ip,
    });

    res.status(201).json({ agent: { ...created, id: String(created._id) } });
  } catch (err) {
    console.error("Create agent error:", err.message);
    res.status(500).json({ message: "Failed to create custom agent." });
  }
});

router.put("/agents/:id", async (req, res) => {
  try {
    const existing = await db.repo("AgentConfiguration").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!existing) return res.status(404).json({ message: "Agent not found." });

    const isOrgAdmin = ["owner", "admin"].includes(req.membership?.role);
    const patch = {};
    if (existing.isBuiltIn) {
      // Built-in core agents allow model override & toggle by owner/admin, preserving core identity
      if (!isOrgAdmin) {
        return res.status(403).json({ message: "Only organization admins can adjust built-in agent models." });
      }
      if (
        req.body.toolPermissions !== undefined ||
        req.body.systemInstructions !== undefined ||
        req.body.isBuiltIn !== undefined
      ) {
        return res.status(400).json({
          message: "Built-in system agent permissions and instructions cannot be modified.",
        });
      }
      if (req.body.providerKey !== undefined) patch.providerKey = req.body.providerKey;
      if (req.body.modelId !== undefined) patch.modelId = req.body.modelId;
      if (req.body.modelSelectionMode !== undefined) patch.modelSelectionMode = req.body.modelSelectionMode;
      if (typeof req.body.enabled === "boolean") patch.enabled = req.body.enabled;
    } else {
      if (!canMutateCustomAgent(existing, req)) {
        return res.status(403).json({ message: "Not authorized to modify this custom agent." });
      }

      const permCheck = validateAndSanitizeToolPermissions(
        req.body.toolPermissions,
        existing.toolPermissions || {},
        { allowDelegationGrant: isOrgAdmin || Boolean(req.isPlatformAdmin) }
      );
      if (!permCheck.valid) {
        return res.status(permCheck.status).json({ message: permCheck.message });
      }

      if (typeof req.body.name === "string" && req.body.name.trim()) patch.name = req.body.name.trim().slice(0, 80);
      if (typeof req.body.description === "string") patch.description = req.body.description.slice(0, 300);
      if (typeof req.body.systemInstructions === "string" && req.body.systemInstructions.trim()) {
        patch.systemInstructions = req.body.systemInstructions.trim().slice(0, 8000);
      }
      if (req.body.category) patch.category = req.body.category;
      if (["personal", "business", "shared"].includes(req.body.experienceScope)) {
        patch.experienceScope = req.body.experienceScope;
      }
      if (req.body.providerKey !== undefined) patch.providerKey = req.body.providerKey;
      if (req.body.modelId !== undefined) patch.modelId = req.body.modelId;
      if (["specific", "default", "auto"].includes(req.body.modelSelectionMode)) {
        patch.modelSelectionMode = req.body.modelSelectionMode;
      }
      if (permCheck.value !== undefined) patch.toolPermissions = permCheck.value;
      if (req.body.contextSettings && typeof req.body.contextSettings === "object" && !Array.isArray(req.body.contextSettings)) {
        patch.contextSettings = { ...existing.contextSettings, ...req.body.contextSettings };
      }
      if (req.body.executionConfig && typeof req.body.executionConfig === "object" && !Array.isArray(req.body.executionConfig)) {
        patch.executionConfig = {
          ...existing.executionConfig,
          ...req.body.executionConfig,
          maxToolSteps: Math.min(
            4,
            Math.max(1, Number(req.body.executionConfig.maxToolSteps ?? existing.executionConfig?.maxToolSteps ?? 2))
          ),
        };
      }
      if (typeof req.body.enabled === "boolean") patch.enabled = req.body.enabled;
    }

    const updated = await db.repo("AgentConfiguration").findOneAndUpdate(
      { _id: existing._id, organizationId: req.organizationId },
      patch
    );
    res.json({ agent: { ...updated, id: String(updated._id) } });
  } catch (err) {
    res.status(500).json({ message: "Failed to update agent." });
  }
});

router.delete("/agents/:id", async (req, res) => {
  try {
    const existing = await db.repo("AgentConfiguration").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!existing) return res.status(404).json({ message: "Agent not found." });
    if (existing.isBuiltIn) {
      return res.status(400).json({ message: "Built-in Zytherion agents cannot be deleted." });
    }
    if (!canMutateCustomAgent(existing, req)) {
      return res.status(403).json({ message: "You do not have permission to delete this agent." });
    }

    await db.repo("AgentConfiguration").deleteOne({
      _id: existing._id,
      organizationId: req.organizationId,
    });
    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "agent.deleted",
      resourceType: "agent",
      resourceId: existing._id,
      summary: `Deleted custom agent '${existing.name}'.`,
      ipAddress: req.ip,
    });
    res.json({ message: "Custom agent deleted." });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete agent." });
  }
});

module.exports = router;
