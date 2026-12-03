const express = require("express");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
  requireOrgRole,
  recordAuditLog,
  adminLimiter,
} = require("../security/auth");

const router = express.Router();

router.use(authenticateToken, attachOrganizationContext);

router.get("/org", async (req, res) => {
  try {
    const settings = await db.repo("OrganizationSettings").findOne({
      organizationId: req.organizationId,
    });
    const memberships = await db.repo("OrganizationMembership").find({
      organizationId: req.organizationId,
    });
    const projects = await db.repo("Project").find(
      { organizationId: req.organizationId, archived: false },
      { sort: { createdAt: -1 } }
    );

    const safeSettings = req.isPlatformAdmin
      ? settings
      : settings
      ? {
          organizationId: settings.organizationId,
          defaultExperienceMode: settings.defaultExperienceMode,
          fallbackEnabled: settings.fallbackEnabled,
          allowCustomAgents: settings.allowCustomAgents,
          allowExternalWebSearch: settings.allowExternalWebSearch,
        }
      : null;

    res.json({
      organization: {
        ...req.org,
        id: String(req.org._id),
      },
      membership: {
        role: req.membership.role,
        permissions: req.membership.permissions,
        status: req.membership.status,
      },
      permissions: {
        isPlatformAdmin: Boolean(req.isPlatformAdmin),
        canManageProviders: Boolean(req.isPlatformAdmin),
      },
      memberCount: memberships.length,
      settings: safeSettings,
      projects: projects.map((p) => ({ ...p, id: String(p._id) })),
      experiences: {
        personal: { available: true, label: "Personal Workspace" },
        business: {
          available: true,
          label: req.org.name,
          collaborationFoundation: {
            multiOrgOnboarding: false,
            teamInvitesStatus: "staged_for_future_release",
            note: "Schema & RBAC foundations are active; multi-user team invitations are staged for a future release.",
          },
        },
      },
    });
  } catch (err) {
    console.error("Org get error:", err.message);
    res.status(500).json({ message: "Failed to load organization workspace." });
  }
});

router.put("/org/settings", adminLimiter, requireOrgRole("owner", "admin"), async (req, res) => {
  try {
    const {
      defaultExperienceMode,
      defaultProviderKey,
      defaultModelId,
      fallbackEnabled,
      fallbackChain,
      allowCustomAgents,
      allowExternalWebSearch,
      retentionDays,
    } = req.body;

    const patch = {};
    if (defaultExperienceMode && ["personal", "business"].includes(defaultExperienceMode)) {
      patch.defaultExperienceMode = defaultExperienceMode;
    }
    if (typeof defaultProviderKey === "string") patch.defaultProviderKey = defaultProviderKey;
    if (typeof defaultModelId === "string") patch.defaultModelId = defaultModelId;
    if (typeof fallbackEnabled === "boolean") patch.fallbackEnabled = fallbackEnabled;
    if (Array.isArray(fallbackChain)) {
      patch.fallbackChain = fallbackChain
        .filter((f) => f && f.providerKey && f.modelId)
        .slice(0, 6);
    }
    if (typeof allowCustomAgents === "boolean") patch.allowCustomAgents = allowCustomAgents;
    if (typeof allowExternalWebSearch === "boolean") {
      patch.allowExternalWebSearch = allowExternalWebSearch;
    }
    if (typeof retentionDays === "number" && retentionDays >= 7 && retentionDays <= 3650) {
      patch.retentionDays = retentionDays;
    }

    const updated = await db.repo("OrganizationSettings").findOneAndUpdate(
      { organizationId: req.organizationId },
      patch,
      { upsert: true }
    );

    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "organization.settings_updated",
      resourceType: "organization_settings",
      resourceId: req.organizationId,
      summary: `Updated organization settings (${Object.keys(patch).join(", ") || "no-op"}).`,
      metadata: patch,
      ipAddress: req.ip,
    });

    res.json({ message: "Organization settings updated.", settings: updated });
  } catch (err) {
    res.status(500).json({ message: "Failed to update organization settings." });
  }
});

router.get("/org/audit-logs", requireOrgRole("owner", "admin"), async (req, res) => {
  try {
    const logs = await db.repo("AuditLog").find(
      { organizationId: req.organizationId },
      { sort: { createdAt: -1 }, limit: 100 }
    );
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ message: "Failed to load audit logs." });
  }
});

router.get("/projects", async (req, res) => {
  try {
    const { experienceMode } = req.query;
    const filter = { organizationId: req.organizationId, archived: false };
    if (experienceMode && ["personal", "business"].includes(experienceMode)) {
      filter.experienceMode = experienceMode;
    }
    const projects = await db.repo("Project").find(filter, { sort: { createdAt: -1 } });
    res.json({ projects: projects.map((p) => ({ ...p, id: String(p._id) })) });
  } catch (err) {
    res.status(500).json({ message: "Failed to fetch projects." });
  }
});

function canMutateProject(existing, req) {
  if (!req.membership || req.membership.role === "viewer") return false;
  const isOrgAdmin = ["owner", "admin"].includes(req.membership.role);
  // Legacy records without ownerUserId are restricted to org admins/owners
  if (!existing.ownerUserId) return isOrgAdmin;
  const isOwner = String(existing.ownerUserId) === String(req.user.id);
  if (existing.experienceMode === "personal") {
    return isOwner;
  }
  return isOwner || isOrgAdmin;
}

router.post("/projects", async (req, res) => {
  try {
    if (!["owner", "admin", "member"].includes(req.membership?.role)) {
      return res.status(403).json({ message: "Insufficient permissions to create projects." });
    }
    const {
      name,
      description = "",
      experienceMode = "personal",
      color = "#3478F6",
      instructions = "",
      sharedKnowledgeNotes = "",
    } = req.body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ message: "Project name is required." });
    }

    const created = await db.repo("Project").create({
      organizationId: req.organizationId,
      ownerUserId: String(req.user.id),
      name: name.trim().slice(0, 80),
      description: String(description).slice(0, 500),
      experienceMode: ["personal", "business"].includes(experienceMode) ? experienceMode : "personal",
      color,
      instructions: String(instructions).slice(0, 4000),
      sharedKnowledgeNotes: String(sharedKnowledgeNotes).slice(0, 6000),
      archived: false,
    });

    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "project.created",
      resourceType: "project",
      resourceId: created._id,
      summary: `Created ${created.experienceMode} project '${created.name}'.`,
      ipAddress: req.ip,
    });

    res.status(201).json({ project: { ...created, id: String(created._id) } });
  } catch (err) {
    res.status(500).json({ message: "Failed to create project." });
  }
});

router.put("/projects/:id", async (req, res) => {
  try {
    const existing = await db.repo("Project").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!existing) return res.status(404).json({ message: "Project not found." });
    if (!canMutateProject(existing, req)) {
      return res.status(403).json({ message: "Not authorized to modify this project." });
    }

    const patch = {};
    if (typeof req.body.name === "string" && req.body.name.trim()) patch.name = req.body.name.trim().slice(0, 80);
    if (typeof req.body.description === "string") patch.description = req.body.description.slice(0, 500);
    if (typeof req.body.instructions === "string") patch.instructions = req.body.instructions.slice(0, 4000);
    if (typeof req.body.sharedKnowledgeNotes === "string") {
      patch.sharedKnowledgeNotes = req.body.sharedKnowledgeNotes.slice(0, 6000);
    }
    if (typeof req.body.color === "string") patch.color = req.body.color;

    const updated = await db.repo("Project").findOneAndUpdate(
      { _id: existing._id, organizationId: req.organizationId },
      patch
    );
    res.json({ project: { ...updated, id: String(updated._id) } });
  } catch (err) {
    res.status(500).json({ message: "Failed to update project." });
  }
});

router.delete("/projects/:id", async (req, res) => {
  try {
    const existing = await db.repo("Project").findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!existing) return res.status(404).json({ message: "Project not found." });
    if (!canMutateProject(existing, req)) {
      return res.status(403).json({ message: "Not authorized to delete this project." });
    }

    await db.repo("Project").deleteOne({ _id: existing._id, organizationId: req.organizationId });
    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "project.deleted",
      resourceType: "project",
      resourceId: existing._id,
      summary: `Deleted project '${existing.name}'.`,
      ipAddress: req.ip,
    });
    res.json({ message: "Project deleted." });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete project." });
  }
});

module.exports = router;
