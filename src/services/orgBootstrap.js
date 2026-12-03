const bcrypt = require("bcryptjs");
const config = require("../config/env");
const { db } = require("../db/database");
const { ensureOrganizationProviders } = require("../providers/providerRegistry");
const { ensureOrganizationModels } = require("../providers/modelRegistry");
const { ensureOrganizationAgents } = require("../agents/defaultAgents");
const { recordAuditLog } = require("../security/auth");
const { migrateEncryptedProviderCredentials } = require("./credentialMigration");
const { normalizeEmail, findUserByNormalizedEmail } = require("../utils/email");

const ZYTHERION_BRANDING = {
  primaryColor: "#3478F6",
  secondaryColor: "#37D5F2",
  backgroundColor: "#080D19",
  surfaceColor: "#101A2C",
  textColor: "#F5F7FC",
};

async function ensureUserPreferences(userId, organizationId) {
  const repo = db.repo("UserPreferences");
  let prefs = await repo.findOne({ userId: String(userId) });
  if (!prefs) {
    prefs = await repo.create({
      userId: String(userId),
      organizationId: String(organizationId),
      experienceMode: "personal",
      defaultProviderKey: null,
      defaultModelId: null,
      autoModelSelection: false,
      fallbackEnabled: true,
      theme: "dark",
      language: "en",
      notifications: true,
      autoDeleteChat: false,
      autoDeleteAfterDays: 30,
      enableExport: true,
      savedPrompts: [
        {
          id: "prompt_arch_review",
          title: "Architecture & Risk Review",
          content: "Analyze this system design for security risks, scalability bottlenecks, and single points of failure.",
          category: "coding",
          experienceMode: "business",
          createdAt: new Date().toISOString(),
        },
        {
          id: "prompt_exec_brief",
          title: "Executive Brief",
          content: "Summarize the following topic into an executive brief with Key Findings, Strategic Trade-offs, and Recommended Next Steps.",
          category: "business",
          experienceMode: "personal",
          createdAt: new Date().toISOString(),
        },
      ],
    });
  }
  return prefs;
}

async function ensureOrgSeedResources(organizationId, ownerUserId) {
  const settingsRepo = db.repo("OrganizationSettings");
  let settings = await settingsRepo.findOne({ organizationId: String(organizationId) });
  if (!settings) {
    settings = await settingsRepo.create({
      organizationId: String(organizationId),
      defaultExperienceMode: "personal",
      defaultProviderKey: "openrouter",
      defaultModelId: "openai/gpt-4o-mini",
      fallbackEnabled: true,
      fallbackChain: [
        { providerKey: "openrouter", modelId: "openrouter/free" },
        { providerKey: "openrouter", modelId: "google/gemma-4-31b-it:free" },
      ],
      allowCustomAgents: true,
      allowExternalWebSearch: true,
      retentionDays: 90,
      collaborationEnabled: false,
    });
  } else if (Array.isArray(settings.fallbackChain)) {
    const replacements = {
      "google/gemini-2.0-flash-001": "google/gemma-4-31b-it:free",
      "google/gemini-4-hydrogen": "openrouter/free",
      "anthropic/claude-3.5-sonnet": "google/gemma-4-31b-it:free",
      "anthropic/claude-sonnet-5.5": "google/gemma-4-31b-it:free",
      "deepseek/deepseek-r1": "nvidia/nemotron-3-ultra-550b-a55b:free",
    };
    let changed = false;
    const nextChain = settings.fallbackChain.map((item) => {
      if (item && replacements[item.modelId]) {
        changed = true;
        return { ...item, modelId: replacements[item.modelId] };
      }
      return item;
    });
    if (changed) {
      await settingsRepo.updateOne({ _id: settings._id }, { fallbackChain: nextChain });
    }
  }

  await ensureOrganizationProviders(organizationId);
  await migrateEncryptedProviderCredentials();
  await ensureOrganizationModels(organizationId);
  await ensureOrganizationAgents(organizationId, ownerUserId);

  const projectRepo = db.repo("Project");
  const existingProjects = await projectRepo.find({ organizationId: String(organizationId) });
  if (existingProjects.length === 0) {
    await projectRepo.create({
      organizationId: String(organizationId),
      ownerUserId: String(ownerUserId),
      name: "Personal Research & Scratchpad",
      description: "Private developer workspace for experiments, synthesis, and prompt iteration.",
      experienceMode: "personal",
      color: "#37D5F2",
      instructions: "Keep outputs concise, practical, and directly actionable.",
      sharedKnowledgeNotes: "",
      archived: false,
    });
    await projectRepo.create({
      organizationId: String(organizationId),
      ownerUserId: String(ownerUserId),
      name: "Zytherion Platform Core",
      description: "Zytherion Technologies engineering, architecture, and product strategy workspace.",
      experienceMode: "business",
      color: "#3478F6",
      instructions: "Maintain Zytherion Technologies architectural standards, security posture, and multi-provider reliability.",
      sharedKnowledgeNotes: "Product: Zytherion AI | Organization: Zytherion Technologies | Tagline: Intelligence. Without Limits.",
      archived: false,
    });
  }
}

function resolveExplicitOwnerConfig() {
  const adminUserId = config.adminUserId ? String(config.adminUserId).trim() : "";
  const candidateEmail = normalizeEmail(config.adminEmail);
  const isPlaceholder = !candidateEmail || /your_|example|changeme/i.test(candidateEmail);
  const adminEmail =
    !isPlaceholder && (config.hasExplicitAdminEmail || candidateEmail !== "developer@zytherion.ai")
      ? candidateEmail
      : "";
  return {
    adminUserId,
    adminEmail,
    hasConfiguredOwner: Boolean(adminUserId || adminEmail),
  };
}

/**
 * Ensures the verified owner has active "owner" membership, defaultOrganizationId (if unset),
 * and default preferences in an idempotent manner without modifying unrelated accounts.
 */
async function ensureOwnerMembershipAndDefaults(ownerUser, zytherionOrg) {
  const userRepo = db.repo("User");
  const memberRepo = db.repo("OrganizationMembership");
  const orgIdStr = String(zytherionOrg._id);
  const ownerIdStr = String(ownerUser._id);

  const existingMembership = await memberRepo.findOne({
    organizationId: orgIdStr,
    userId: ownerIdStr,
  });
  if (!existingMembership) {
    await memberRepo.create({
      organizationId: orgIdStr,
      userId: ownerIdStr,
      role: "owner",
      permissions: ["*"],
      status: "active",
      joinedAt: new Date().toISOString(),
    });
  } else if (existingMembership.role !== "owner" || existingMembership.status !== "active") {
    await memberRepo.updateOne(
      { _id: existingMembership._id },
      { role: "owner", status: "active", permissions: ["*"] }
    );
  }

  if (!ownerUser.defaultOrganizationId) {
    await userRepo.updateOne(
      { _id: ownerUser._id },
      { defaultOrganizationId: orgIdStr }
    );
  }

  await ensureUserPreferences(ownerUser._id, zytherionOrg._id);
}

/**
 * Bootstraps Zytherion Technologies on server startup.
 * Requires an explicitly configured ADMIN_EMAIL or ADMIN_USER_ID and never
 * silently assigns ownership to an arbitrary existing user (e.g. existingUsers[0]).
 */
async function bootstrapZytherionOrganization() {
  const orgRepo = db.repo("Organization");
  const userRepo = db.repo("User");

  const { adminUserId, adminEmail, hasConfiguredOwner } = resolveExplicitOwnerConfig();
  let zytherionOrg = await orgRepo.findOne({ slug: "zytherion-technologies" });

  // Case 1: Organization already has a concrete (non-pending) owner — verify owner integrity without overwriting
  if (zytherionOrg && zytherionOrg.ownerUserId && zytherionOrg.ownerUserId !== "pending_developer_owner") {
    const existingOwner = await userRepo.findById(zytherionOrg.ownerUserId);
    if (!existingOwner) {
      throw new Error(
        `Zytherion Technologies bootstrap halted: organization references missing ownerUserId '${zytherionOrg.ownerUserId}'. Repair ownership explicitly before starting.`
      );
    }
    await ensureOwnerMembershipAndDefaults(existingOwner, zytherionOrg);
    await ensureOrgSeedResources(zytherionOrg._id, zytherionOrg.ownerUserId);
    return zytherionOrg;
  }

  // Require explicit owner identity configuration before bootstrapping or claiming pending ownership
  if (!hasConfiguredOwner) {
    throw new Error(
      "Zytherion Technologies bootstrap halted: no explicit owner identity is configured. Set ADMIN_EMAIL or ADMIN_USER_ID in environment configuration before starting."
    );
  }

  // Look up explicit owner ONLY by ADMIN_USER_ID or case-insensitive normalized ADMIN_EMAIL (never existingUsers[0])
  let ownerUser = null;
  if (adminUserId) {
    ownerUser = await userRepo.findById(adminUserId);
    if (ownerUser && adminEmail && normalizeEmail(ownerUser.email) !== adminEmail) {
      throw new Error(
        "Zytherion Technologies bootstrap halted: configured ADMIN_USER_ID does not match configured ADMIN_EMAIL."
      );
    }
  } else if (adminEmail) {
    ownerUser = await findUserByNormalizedEmail(userRepo, adminEmail);
  }

  const existingUserCount = await userRepo.countDocuments({});
  if (!ownerUser && (adminUserId || existingUserCount > 0)) {
    throw new Error(
      `Zytherion Technologies bootstrap halted: ${existingUserCount} existing user(s) found in database, but none match the configured ADMIN_EMAIL or ADMIN_USER_ID. Automatic fallback ownership assignment is disabled; configure ADMIN_EMAIL or ADMIN_USER_ID to an explicit owner account first.`
    );
  }

  if (!zytherionOrg) {
    const initialOwnerId = ownerUser ? String(ownerUser._id) : "pending_developer_owner";
    zytherionOrg = await orgRepo.create({
      name: "Zytherion Technologies",
      slug: "zytherion-technologies",
      tagline: "Intelligence. Without Limits.",
      type: "personal_developer",
      ownerUserId: initialOwnerId,
      branding: ZYTHERION_BRANDING,
      plan: "developer_founder",
      status: "active",
    });

    await recordAuditLog({
      organizationId: zytherionOrg._id,
      actorEmail: ownerUser?.email || "system",
      action: "organization.initialized",
      resourceType: "organization",
      resourceId: zytherionOrg._id,
      summary: "Initialized Zytherion Technologies personal developer organization.",
    });
  }

  if (ownerUser) {
    if (zytherionOrg.ownerUserId === "pending_developer_owner") {
      await orgRepo.updateOne({ _id: zytherionOrg._id }, { ownerUserId: String(ownerUser._id) });
      zytherionOrg.ownerUserId = String(ownerUser._id);
    }
    await ensureOwnerMembershipAndDefaults(ownerUser, zytherionOrg);
  }

  await ensureOrgSeedResources(zytherionOrg._id, zytherionOrg.ownerUserId);
  return zytherionOrg;
}

/**
 * Assigns an organization to a newly registered or logging-in user without forcing a multi-org onboarding flow.
 * Only a user explicitly matching configured ADMIN_EMAIL / ADMIN_USER_ID may claim Zytherion Technologies;
 * all other accounts receive isolated personal developer organizations.
 */
async function provisionUserWorkspace(user) {
  const orgRepo = db.repo("Organization");
  const memberRepo = db.repo("OrganizationMembership");
  const userRepo = db.repo("User");

  const existingMemberships = await memberRepo.find({
    userId: String(user._id),
    status: "active",
  });

  if (existingMemberships.length > 0) {
    const primaryOrgId = user.defaultOrganizationId || existingMemberships[0].organizationId;
    await ensureOrgSeedResources(primaryOrgId, user._id);
    await ensureUserPreferences(user._id, primaryOrgId);
    return primaryOrgId;
  }

  const { adminUserId, adminEmail } = resolveExplicitOwnerConfig();
  const isExplicitConfiguredOwner =
    (adminUserId && String(user._id) === adminUserId) ||
    (adminEmail && normalizeEmail(user.email) === adminEmail);

  const zytherionOrg = await orgRepo.findOne({ slug: "zytherion-technologies" });
  if (
    zytherionOrg &&
    isExplicitConfiguredOwner &&
    (zytherionOrg.ownerUserId === "pending_developer_owner" ||
      String(zytherionOrg.ownerUserId) === String(user._id))
  ) {
    await orgRepo.updateOne(
      { _id: zytherionOrg._id },
      { ownerUserId: String(user._id) }
    );
    await memberRepo.create({
      organizationId: String(zytherionOrg._id),
      userId: String(user._id),
      role: "owner",
      permissions: ["*"],
      status: "active",
      joinedAt: new Date().toISOString(),
    });
    await userRepo.updateOne(
      { _id: user._id },
      { defaultOrganizationId: String(zytherionOrg._id) }
    );
    await ensureOrgSeedResources(zytherionOrg._id, user._id);
    await ensureUserPreferences(user._id, zytherionOrg._id);
    await recordAuditLog({
      organizationId: zytherionOrg._id,
      actorUserId: user._id,
      actorEmail: user.email,
      action: "organization.owner_claimed",
      resourceType: "organization",
      resourceId: zytherionOrg._id,
      summary: `Developer owner ${user.email} claimed Zytherion Technologies workspace.`,
    });
    return String(zytherionOrg._id);
  }

  // Create isolated personal developer organization for additional accounts
  const handle = user.email.split("@")[0].replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  const slug = `${handle}-${String(user._id).slice(-6)}`;
  const personalOrg = await orgRepo.create({
    name: `${handle} Workspace`,
    slug,
    tagline: "Intelligence. Without Limits.",
    type: "personal_developer",
    ownerUserId: String(user._id),
    branding: ZYTHERION_BRANDING,
    plan: "personal",
    status: "active",
  });

  await memberRepo.create({
    organizationId: String(personalOrg._id),
    userId: String(user._id),
    role: "owner",
    permissions: ["*"],
    status: "active",
    joinedAt: new Date().toISOString(),
  });
  await userRepo.updateOne(
    { _id: user._id },
    { defaultOrganizationId: String(personalOrg._id) }
  );
  await ensureOrgSeedResources(personalOrg._id, user._id);
  await ensureUserPreferences(user._id, personalOrg._id);
  return String(personalOrg._id);
}

module.exports = {
  bootstrapZytherionOrganization,
  provisionUserWorkspace,
  ensureUserPreferences,
  ensureOrgSeedResources,
  ZYTHERION_BRANDING,
};
