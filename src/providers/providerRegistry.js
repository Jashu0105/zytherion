const config = require("../config/env");
const { db } = require("../db/database");
const { encryptSecret, decryptSecret, maskSecret } = require("../security/crypto");
const OpenAIAdapter = require("./adapters/openaiAdapter");
const AnthropicAdapter = require("./adapters/anthropicAdapter");
const GeminiAdapter = require("./adapters/geminiAdapter");
const OpenRouterAdapter = require("./adapters/openrouterAdapter");
const CompatibleAdapter = require("./adapters/compatibleAdapter");

const ADAPTERS = {
  openrouter: new OpenRouterAdapter(),
  openai: new OpenAIAdapter(),
  anthropic: new AnthropicAdapter(),
  gemini: new GeminiAdapter(),
  compatible: new CompatibleAdapter(),
};

const DEFAULT_PROVIDER_SPECS = [
  {
    providerKey: "openrouter",
    displayName: "OpenRouter",
    description: "Unified multi-provider gateway routing OpenAI, Anthropic, Google, and open-weight models.",
    adapterType: "openrouter",
    baseUrl: config.providers.openrouter.baseUrl,
    enabled: true,
    supports: { streaming: true, tools: true, vision: true, reasoning: true, customEndpoint: true },
  },
  {
    providerKey: "openai",
    displayName: "OpenAI",
    description: "Direct integration with OpenAI GPT and reasoning models.",
    adapterType: "openai",
    baseUrl: config.providers.openai.baseUrl,
    enabled: true,
    supports: { streaming: true, tools: true, vision: true, reasoning: true, customEndpoint: true },
  },
  {
    providerKey: "anthropic",
    displayName: "Anthropic",
    description: "Direct integration with Anthropic Claude models.",
    adapterType: "anthropic",
    baseUrl: config.providers.anthropic.baseUrl,
    enabled: true,
    supports: { streaming: true, tools: false, vision: true, reasoning: true, customEndpoint: true },
  },
  {
    providerKey: "gemini",
    displayName: "Google Gemini",
    description: "Direct integration with Google Gemini multimodal and fast reasoning models.",
    adapterType: "gemini",
    baseUrl: config.providers.gemini.baseUrl,
    enabled: true,
    supports: { streaming: true, tools: false, vision: true, reasoning: true, customEndpoint: true },
  },
  {
    providerKey: "compatible",
    displayName: "Open-Source / Compatible Endpoint",
    description: "Connect Ollama, vLLM, LM Studio, or any OpenAI-compatible inference server.",
    adapterType: "compatible",
    baseUrl: config.providers.compatible.baseUrl,
    enabled: true,
    supports: { streaming: true, tools: true, vision: false, reasoning: true, customEndpoint: true },
  },
];

function getAdapter(providerKey) {
  return ADAPTERS[providerKey] || null;
}

function getEnvCredentials(providerKey) {
  const envEntry = config.providers[providerKey];
  if (!envEntry) return { apiKey: "", baseUrl: "" };
  return {
    apiKey: envEntry.apiKey || "",
    baseUrl: envEntry.baseUrl || "",
  };
}

function resolveProviderCredentials(providerDoc) {
  const envCreds = getEnvCredentials(providerDoc.providerKey);
  const dbKey = providerDoc.encryptedApiKey ? decryptSecret(providerDoc.encryptedApiKey) : "";
  const apiKey = dbKey || envCreds.apiKey || "";
  const baseUrl = providerDoc.baseUrl || envCreds.baseUrl || "";
  const credentialSource = dbKey ? "database" : envCreds.apiKey ? "env" : "none";
  return { apiKey, baseUrl, credentialSource };
}

function sanitizeProviderForClient(providerDoc) {
  const creds = resolveProviderCredentials(providerDoc);
  const adapter = getAdapter(providerDoc.providerKey);
  const validation = adapter ? adapter.validateConfig(creds) : { valid: false };
  return {
    id: String(providerDoc._id),
    providerKey: providerDoc.providerKey,
    displayName: providerDoc.displayName,
    description: providerDoc.description,
    adapterType: providerDoc.adapterType,
    baseUrl: creds.baseUrl,
    enabled: Boolean(providerDoc.enabled),
    status: !providerDoc.enabled
      ? "disabled"
      : !validation.valid
      ? "missing_credentials"
      : providerDoc.status || "configured",
    hasCredentials: Boolean(creds.apiKey) || (providerDoc.providerKey === "compatible" && Boolean(creds.baseUrl)),
    credentialSource: creds.credentialSource,
    maskedKey: creds.apiKey ? maskSecret(creds.apiKey) : "",
    lastCheckedAt: providerDoc.lastCheckedAt || null,
    lastError: providerDoc.lastError || null,
    supports: providerDoc.supports || {},
  };
}

async function ensureOrganizationProviders(organizationId) {
  const repo = db.repo("AIProvider");
  const existing = await repo.find({ organizationId: String(organizationId) });
  const existingKeys = new Set(existing.map((p) => p.providerKey));

  for (const spec of DEFAULT_PROVIDER_SPECS) {
    if (!existingKeys.has(spec.providerKey)) {
      const envCreds = getEnvCredentials(spec.providerKey);
      const adapter = getAdapter(spec.providerKey);
      const valid = adapter ? adapter.validateConfig(envCreds).valid : false;
      await repo.create({
        organizationId: String(organizationId),
        ...spec,
        encryptedApiKey: null,
        status: valid ? "configured" : "missing_credentials",
        lastCheckedAt: null,
        lastError: null,
      });
    }
  }

  return repo.find({ organizationId: String(organizationId) });
}

async function listProviders(organizationId) {
  const docs = await ensureOrganizationProviders(organizationId);
  return docs.map(sanitizeProviderForClient);
}

async function getProviderWithCredentials(organizationId, providerKey) {
  await ensureOrganizationProviders(organizationId);
  const doc = await db.repo("AIProvider").findOne({
    organizationId: String(organizationId),
    providerKey,
  });
  if (!doc) return null;
  const creds = resolveProviderCredentials(doc);
  return { doc, creds, adapter: getAdapter(providerKey) };
}

async function testProviderConnection(organizationId, providerKey) {
  const entry = await getProviderWithCredentials(organizationId, providerKey);
  if (!entry || !entry.adapter) {
    throw new Error(`Unsupported provider '${providerKey}'`);
  }
  const { doc, creds, adapter } = entry;
  if (!doc.enabled) {
    await db.repo("AIProvider").updateOne(
      { _id: doc._id },
      { status: "disabled", lastCheckedAt: new Date().toISOString(), lastError: null }
    );
    const updated = await db.repo("AIProvider").findById(doc._id);
    return sanitizeProviderForClient(updated);
  }

  const validation = adapter.validateConfig(creds);
  if (!validation.valid) {
    await db.repo("AIProvider").updateOne(
      { _id: doc._id },
      {
        status: "missing_credentials",
        lastCheckedAt: new Date().toISOString(),
        lastError: validation.reason,
      }
    );
    const updated = await db.repo("AIProvider").findById(doc._id);
    return sanitizeProviderForClient(updated);
  }

  const check = await adapter.checkConnection(creds);
  await db.repo("AIProvider").updateOne(
    { _id: doc._id },
    {
      status: check.ok ? "connected" : "error",
      lastCheckedAt: new Date().toISOString(),
      lastError: check.ok ? null : check.error || "Connection test failed",
    }
  );
  const updated = await db.repo("AIProvider").findById(doc._id);
  return {
    ...sanitizeProviderForClient(updated),
    remoteModelCount: check.modelCount ?? null,
  };
}

async function configureProvider(organizationId, providerKey, updates = {}) {
  const entry = await getProviderWithCredentials(organizationId, providerKey);
  if (!entry || !entry.adapter) {
    throw new Error(`Unsupported provider '${providerKey}'`);
  }
  const { doc, adapter } = entry;
  const patch = {};

  if (typeof updates.enabled === "boolean") {
    patch.enabled = updates.enabled;
  }
  if (typeof updates.baseUrl === "string") {
    patch.baseUrl = updates.baseUrl.trim();
  }
  if (updates.clearKey === true) {
    patch.encryptedApiKey = null;
  } else if (typeof updates.apiKey === "string" && updates.apiKey.trim()) {
    patch.encryptedApiKey = encryptSecret(updates.apiKey.trim());
  }

  const mergedDoc = { ...doc, ...patch };
  const mergedCreds = resolveProviderCredentials(mergedDoc);
  const validation = adapter.validateConfig(mergedCreds);

  if (!mergedDoc.enabled) {
    patch.status = "disabled";
    patch.lastError = null;
  } else if (!validation.valid) {
    patch.status = "missing_credentials";
    patch.lastError = validation.reason;
  } else {
    patch.status = "configured";
    patch.lastError = null;
  }

  await db.repo("AIProvider").updateOne({ _id: doc._id }, patch);

  if (updates.testConnection !== false && mergedDoc.enabled && validation.valid) {
    return testProviderConnection(organizationId, providerKey);
  }

  const updated = await db.repo("AIProvider").findById(doc._id);
  return sanitizeProviderForClient(updated);
}

module.exports = {
  getAdapter,
  listProviders,
  ensureOrganizationProviders,
  getProviderWithCredentials,
  testProviderConnection,
  configureProvider,
  sanitizeProviderForClient,
};
