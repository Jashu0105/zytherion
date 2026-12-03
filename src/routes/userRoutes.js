const express = require("express");
const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
} = require("../security/auth");
const { validatePasswordStrength } = require("../security/passwordPolicy");
const { ensureUserPreferences } = require("../services/orgBootstrap");

const router = express.Router();

function calculateAccountAge(createdDate) {
  const now = new Date();
  const created = new Date(createdDate || Date.now());
  const diffDays = Math.max(1, Math.ceil(Math.abs(now - created) / (1000 * 60 * 60 * 24)));
  if (diffDays <= 1) return "1 day";
  if (diffDays < 30) return `${diffDays} days`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} months`;
  return `${Math.floor(diffDays / 365)} years`;
}

router.get("/profile", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const user = await db.repo("User").findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const prefs = await ensureUserPreferences(user._id, req.organizationId);

    res.json({
      message: "Profile retrieved",
      user: {
        id: String(user._id),
        email: user.email,
        name: user.name || user.email.split("@")[0],
        verified: Boolean(user.verified),
        createdAt: user.createdAt,
        lastLogin: user.lastLogin,
        accountAge: calculateAccountAge(user.createdAt),
      },
      organization: {
        id: String(req.org._id),
        name: req.org.name,
        slug: req.org.slug,
        tagline: req.org.tagline,
        type: req.org.type,
        role: req.membership.role,
        plan: req.org.plan,
      },
      permissions: {
        isPlatformAdmin: Boolean(req.isPlatformAdmin),
        canManageProviders: Boolean(req.isPlatformAdmin),
      },
      preferences: prefs,
    });
  } catch (err) {
    console.error("Profile fetch error:", err.message);
    res.status(500).json({ message: "Failed to fetch profile" });
  }
});

router.post("/change-password", authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ message: "All fields required" });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: "New passwords do not match" });
    }
    const pwCheck = validatePasswordStrength(newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({
        message: pwCheck.message,
        errors: pwCheck.errors,
      });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ message: "New password must be different from current" });
    }

    const userRepo = db.repo("User");
    const user = await userRepo.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ message: "Current password is incorrect" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await userRepo.updateOne({ _id: user._id }, { password: hashedPassword });
    res.json({ message: "Password changed successfully" });
  } catch (err) {
    console.error("Password change error:", err.message);
    res.status(500).json({ message: "Failed to change password" });
  }
});

router.get("/settings", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const settings = await ensureUserPreferences(req.user.id, req.organizationId);
    res.json({ message: "Settings retrieved", settings });
  } catch (err) {
    console.error("Settings fetch error:", err.message);
    res.status(500).json({ message: "Failed to fetch settings" });
  }
});

router.post("/settings", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const {
      theme,
      notifications,
      autoDeleteChat,
      autoDeleteAfterDays,
      language,
      enableExport,
      experienceMode,
      defaultProviderKey,
      defaultModelId,
      autoModelSelection,
      fallbackEnabled,
      allowCrossConversationMemory,
    } = req.body;

    if (theme && !["dark", "light"].includes(theme)) {
      return res.status(400).json({ message: "Invalid theme" });
    }
    if (experienceMode && !["personal", "business"].includes(experienceMode)) {
      return res.status(400).json({ message: "Invalid experience mode" });
    }
    if (autoDeleteAfterDays && (autoDeleteAfterDays < 7 || autoDeleteAfterDays > 365)) {
      return res.status(400).json({ message: "Auto-delete days must be between 7 and 365" });
    }

    await ensureUserPreferences(req.user.id, req.organizationId);
    const patch = {};
    if (theme !== undefined) patch.theme = theme;
    if (notifications !== undefined) patch.notifications = Boolean(notifications);
    if (autoDeleteChat !== undefined) patch.autoDeleteChat = Boolean(autoDeleteChat);
    if (autoDeleteAfterDays !== undefined) patch.autoDeleteAfterDays = Number(autoDeleteAfterDays);
    if (language !== undefined) patch.language = language;
    if (enableExport !== undefined) patch.enableExport = Boolean(enableExport);
    if (experienceMode !== undefined) patch.experienceMode = experienceMode;
    if (defaultProviderKey !== undefined) patch.defaultProviderKey = defaultProviderKey;
    if (defaultModelId !== undefined) patch.defaultModelId = defaultModelId;
    if (autoModelSelection !== undefined) patch.autoModelSelection = Boolean(autoModelSelection);
    if (fallbackEnabled !== undefined) patch.fallbackEnabled = Boolean(fallbackEnabled);
    if (allowCrossConversationMemory !== undefined) {
      patch.allowCrossConversationMemory = Boolean(allowCrossConversationMemory);
    }

    const updated = await db.repo("UserPreferences").findOneAndUpdate(
      { userId: String(req.user.id) },
      patch,
      { upsert: true }
    );

    res.json({ message: "Settings updated successfully", settings: updated });
  } catch (err) {
    console.error("Settings update error:", err.message);
    res.status(500).json({ message: "Failed to update settings" });
  }
});

router.get("/prompts", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const prefs = await ensureUserPreferences(req.user.id, req.organizationId);
    res.json({ prompts: prefs.savedPrompts || [] });
  } catch (err) {
    res.status(500).json({ message: "Failed to load saved prompts" });
  }
});

router.post("/prompts", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const { title, content, category = "general", experienceMode = "personal" } = req.body;
    if (!title?.trim() || !content?.trim()) {
      return res.status(400).json({ message: "Prompt title and content are required" });
    }
    const prefs = await ensureUserPreferences(req.user.id, req.organizationId);
    const nextPrompts = [
      {
        id: `prompt_${uuidv4().slice(0, 8)}`,
        title: title.trim().slice(0, 80),
        content: content.trim().slice(0, 4000),
        category,
        experienceMode,
        createdAt: new Date().toISOString(),
      },
      ...(prefs.savedPrompts || []),
    ];
    const updated = await db.repo("UserPreferences").findOneAndUpdate(
      { userId: String(req.user.id) },
      { savedPrompts: nextPrompts }
    );
    res.status(201).json({ prompts: updated.savedPrompts });
  } catch (err) {
    res.status(500).json({ message: "Failed to save prompt" });
  }
});

router.delete("/prompts/:promptId", authenticateToken, attachOrganizationContext, async (req, res) => {
  try {
    const prefs = await ensureUserPreferences(req.user.id, req.organizationId);
    const filtered = (prefs.savedPrompts || []).filter((p) => p.id !== req.params.promptId);
    const updated = await db.repo("UserPreferences").findOneAndUpdate(
      { userId: String(req.user.id) },
      { savedPrompts: filtered }
    );
    res.json({ prompts: updated.savedPrompts });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete prompt" });
  }
});

router.post("/logout-all-devices", authenticateToken, async (req, res) => {
  try {
    await db.repo("User").updateOne({ _id: req.user.id }, { refreshToken: null });
    res.json({ message: "Logged out from all devices", redirectUrl: "/login.html" });
  } catch (err) {
    res.status(500).json({ message: "Failed to logout from all devices" });
  }
});

router.post("/delete-account", authenticateToken, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ message: "Password required" });

    const userId = String(req.user.id);
    const userRepo = db.repo("User");
    const user = await userRepo.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ message: "Password is incorrect" });

    // Check organization memberships and prevent deleting an owner when other active members exist
    const membershipRepo = db.repo("OrganizationMembership");
    const userMemberships = await membershipRepo.find({ userId });
    const soleOrgIds = [];
    const sharedOrgIds = [];

    for (const m of userMemberships) {
      const orgId = String(m.organizationId);
      const allOrgMembers = await membershipRepo.find({ organizationId: orgId });
      const otherMembers = allOrgMembers.filter(
        (om) => String(om.userId) !== userId && om.status !== "suspended"
      );

      if (m.role === "owner" && otherMembers.length > 0) {
        return res.status(409).json({
          message:
            "Cannot delete account while you are the owner of an organization with other members. Transfer ownership first.",
        });
      }

      if (otherMembers.length === 0) {
        soleOrgIds.push(orgId);
      } else {
        sharedOrgIds.push(orgId);
      }
    }

    // 1. Delete user-scoped personal data across all organizations
    await db.repo("Message").deleteMany({ userId });
    await db.repo("Conversation").deleteMany({ userId });
    await db.repo("FileAttachment").deleteMany({ userId });
    await db.repo("UsageRecord").deleteMany({ userId });
    await db.repo("UserPreferences").deleteMany({ userId });

    // 2. For shared organizations, remove only this user's membership and non-built-in personal agents/projects
    for (const orgId of sharedOrgIds) {
      await db.repo("AgentConfiguration").deleteMany({
        organizationId: orgId,
        ownerUserId: userId,
        isBuiltIn: false,
        experienceScope: "personal",
      });
      await db.repo("Project").deleteMany({
        organizationId: orgId,
        ownerUserId: userId,
        experienceMode: "personal",
      });
      await membershipRepo.deleteMany({ organizationId: orgId, userId });
    }

    // 3. For sole-owner organizations, safely clean up all organization-scoped resources
    for (const orgId of soleOrgIds) {
      await db.repo("Message").deleteMany({ organizationId: orgId });
      await db.repo("Conversation").deleteMany({ organizationId: orgId });
      await db.repo("FileAttachment").deleteMany({ organizationId: orgId });
      await db.repo("UsageRecord").deleteMany({ organizationId: orgId });
      await db.repo("AgentConfiguration").deleteMany({ organizationId: orgId });
      await db.repo("Project").deleteMany({ organizationId: orgId });
      await db.repo("AIModel").deleteMany({ organizationId: orgId });
      await db.repo("AIProvider").deleteMany({ organizationId: orgId });
      await db.repo("OrganizationSettings").deleteMany({ organizationId: orgId });
      await db.repo("AuditLog").deleteMany({ organizationId: orgId });
      await membershipRepo.deleteMany({ organizationId: orgId });
      await db.repo("Organization").deleteOne({ _id: orgId });
    }

    // 4. Finally remove user record
    await userRepo.deleteOne({ _id: userId });

    res.json({ message: "Account deleted successfully", redirectUrl: "/login.html" });
  } catch (err) {
    console.error("Account deletion error:", err.message);
    res.status(500).json({ message: "Failed to delete account" });
  }
});

module.exports = router;
