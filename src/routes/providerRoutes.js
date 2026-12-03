const express = require("express");
const { db } = require("../db/database");
const {
  authenticateToken,
  attachOrganizationContext,
  requirePlatformAdmin,
  recordAuditLog,
  adminLimiter,
} = require("../security/auth");
const {
  listProviders,
  configureProvider,
  testProviderConnection,
} = require("../providers/providerRegistry");
const {
  listModels,
  syncModelAvailability,
  registerCustomModel,
  setDefaultModel,
  getAvailableCategories,
} = require("../providers/modelRegistry");

const router = express.Router();

router.use(authenticateToken, attachOrganizationContext);

router.get("/providers", requirePlatformAdmin, async (req, res) => {
  try {
    const providers = await listProviders(req.organizationId);
    res.json({ providers });
  } catch (err) {
    res.status(500).json({ message: "Failed to list AI providers." });
  }
});

router.put(
  "/providers/:providerKey",
  adminLimiter,
  requirePlatformAdmin,
  async (req, res) => {
    try {
      const { providerKey } = req.params;
      const { apiKey, baseUrl, enabled, clearKey, testConnection } = req.body;

      if (baseUrl && typeof baseUrl === "string" && baseUrl.trim() && !/^https?:\/\//i.test(baseUrl.trim())) {
        return res.status(400).json({ message: "Base URL must begin with http:// or https://" });
      }

      const updated = await configureProvider(req.organizationId, providerKey, {
        apiKey,
        baseUrl,
        enabled,
        clearKey,
        testConnection,
      });
      await syncModelAvailability(req.organizationId, { forceRefresh: true });

      await recordAuditLog({
        organizationId: req.organizationId,
        actorUserId: req.user.id,
        actorEmail: req.user.email,
        action: "provider.configured",
        resourceType: "ai_provider",
        resourceId: providerKey,
        summary: `Updated provider '${providerKey}' (enabled=${updated.enabled}, status=${updated.status}${apiKey ? ", credentials updated" : ""}${clearKey ? ", stored key cleared" : ""}).`,
        ipAddress: req.ip,
      });

      res.json({ message: "Provider configuration updated.", provider: updated });
    } catch (err) {
      res.status(400).json({ message: err.message || "Failed to configure provider." });
    }
  }
);

router.post(
  "/providers/:providerKey/test",
  adminLimiter,
  requirePlatformAdmin,
  async (req, res) => {
    try {
      const result = await testProviderConnection(req.organizationId, req.params.providerKey);
      await syncModelAvailability(req.organizationId, { forceRefresh: true });

      await recordAuditLog({
        organizationId: req.organizationId,
        actorUserId: req.user.id,
        actorEmail: req.user.email,
        action: "provider.tested",
        resourceType: "ai_provider",
        resourceId: req.params.providerKey,
        summary: `Tested connection for '${req.params.providerKey}': ${result.status}.`,
        ipAddress: req.ip,
      });

      res.json({ provider: result });
    } catch (err) {
      res.status(400).json({ message: err.message || "Connection check failed." });
    }
  }
);

function sanitizeModelForRegularUser(model) {
  const { providerStatus, providerConfigured, ...rest } = model;
  let safeNote = "";
  if (model.availabilityStatus === "available") {
    safeNote = "Available";
  } else if (model.availabilityStatus === "disabled") {
    safeNote = "Model disabled";
  } else if (model.availabilityStatus === "unverified") {
    safeNote = "Availability unverified";
  } else {
    safeNote = "Currently unavailable";
  }
  return {
    ...rest,
    availabilityNote: safeNote,
  };
}

router.get("/models", async (req, res) => {
  try {
    if (req.query.refresh === "true" && !req.isPlatformAdmin) {
      return res.status(403).json({
        message: "Only the platform administrator can force refresh the model catalog.",
      });
    }
    const forceRefresh = req.query.refresh === "true" && Boolean(req.isPlatformAdmin);
    const includeUnavailable = Boolean(req.isPlatformAdmin && req.query.includeAll === "true");
    const rawModels = await listModels(req.organizationId, {
      includeUnavailable,
      forceRefresh,
    });
    const models = req.isPlatformAdmin
      ? rawModels
      : rawModels.map(sanitizeModelForRegularUser);
    const categories = getAvailableCategories(models);
    const prefs = await db.repo("UserPreferences").findOne({ userId: String(req.user.id) });
    const orgSettings = await db.repo("OrganizationSettings").findOne({
      organizationId: req.organizationId,
    });

    res.json({
      models,
      availableCategories: categories,
      defaults: {
        userDefaultProviderKey: prefs?.defaultProviderKey || null,
        userDefaultModelId: prefs?.defaultModelId || null,
        autoModelSelection: Boolean(prefs?.autoModelSelection),
        orgDefaultProviderKey: orgSettings?.defaultProviderKey || null,
        orgDefaultModelId: orgSettings?.defaultModelId || null,
      },
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load models." });
  }
});

router.post("/models", adminLimiter, requirePlatformAdmin, async (req, res) => {
  try {
    const {
      providerKey,
      modelIdentifier,
      displayName,
      description,
      categories,
      capabilities,
      contextWindow,
      maxOutputTokens,
      inputPer1M,
      outputPer1M,
    } = req.body;

    if (!providerKey || !modelIdentifier?.trim() || !displayName?.trim()) {
      return res.status(400).json({
        message: "providerKey, modelIdentifier, and displayName are required.",
      });
    }

    const models = await registerCustomModel(req.organizationId, {
      providerKey,
      modelIdentifier,
      displayName,
      description,
      categories,
      capabilities,
      contextWindow,
      maxOutputTokens,
      inputPer1M,
      outputPer1M,
    });

    await recordAuditLog({
      organizationId: req.organizationId,
      actorUserId: req.user.id,
      actorEmail: req.user.email,
      action: "model.registered",
      resourceType: "ai_model",
      resourceId: `${providerKey}:${modelIdentifier}`,
      summary: `Registered model '${displayName}' (${providerKey}/${modelIdentifier}).`,
      ipAddress: req.ip,
    });

    res.status(201).json({ models });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to register model." });
  }
});

router.post("/models/default", async (req, res) => {
  try {
    if (req.query.refresh === "true" && !req.isPlatformAdmin) {
      return res.status(403).json({
        message: "Only the platform administrator can force refresh the model catalog.",
      });
    }

    const { providerKey, modelId, autoMode = false, scope = "user" } = req.body;

    if (autoMode) {
      await db.repo("UserPreferences").findOneAndUpdate(
        { userId: String(req.user.id) },
        { autoModelSelection: true },
        { upsert: true }
      );
      return res.json({
        message: "Automatic model selection enabled.",
        autoMode: true,
        autoModelSelection: true,
      });
    }

    if (!providerKey || !modelId) {
      return res.status(400).json({ message: "providerKey and modelId are required." });
    }

    const forceRefresh = req.query.refresh === "true" && Boolean(req.isPlatformAdmin);
    const models = await listModels(req.organizationId, {
      includeUnavailable: true,
      forceRefresh,
    });
    const target = models.find(
      (m) => m.providerKey === providerKey && m.modelIdentifier === modelId
    );
    if (!target) return res.status(404).json({ message: "Model not found." });
    if (
      target.availabilityStatus === "unavailable" ||
      target.availabilityStatus === "disabled"
    ) {
      return res.status(400).json({ message: "Selected model is currently unavailable." });
    }

    await db.repo("UserPreferences").findOneAndUpdate(
      { userId: String(req.user.id) },
      {
        defaultProviderKey: providerKey,
        defaultModelId: modelId,
        autoModelSelection: false,
      },
      { upsert: true }
    );

    if (scope === "organization" && req.isPlatformAdmin) {
      await setDefaultModel(req.organizationId, providerKey, modelId);
      await recordAuditLog({
        organizationId: req.organizationId,
        actorUserId: req.user.id,
        actorEmail: req.user.email,
        action: "model.default_updated",
        resourceType: "ai_model",
        resourceId: `${providerKey}:${modelId}`,
        summary: `Set organization default model to '${target.displayName}'.`,
        ipAddress: req.ip,
      });
    }

    res.json({
      message: `Default model updated to ${target.displayName}.`,
      defaultProviderKey: providerKey,
      defaultModelId: modelId,
      autoModelSelection: false,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to set default model." });
  }
});

module.exports = router;
