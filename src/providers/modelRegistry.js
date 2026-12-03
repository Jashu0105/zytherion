const config = require("../config/env");
const { db } = require("../db/database");
const {
  listProviders,
  getProviderWithCredentials,
} = require("./providerRegistry");

const CATEGORY_LABELS = {
  general: "General purpose",
  reasoning: "Reasoning",
  coding: "Coding",
  research: "Research",
  multimodal: "Multimodal",
  fast: "Fast responses",
};

const DEPRECATED_OPENROUTER_MODEL_IDS = new Set([
  "anthropic/claude-3.5-sonnet",
  "google/gemini-2.0-flash-001",
  "deepseek/deepseek-r1",
  "recursive/flint-v1.0:free",
]);

const LEGACY_HIGH_COST_OPENROUTER_MODEL_IDS = new Set([
  "openai/gpt-4o",
  "anthropic/claude-sonnet-5.5",
  "google/gemini-4-hydrogen",
  "deepseek/deepseek-v4-pro",
  "meta-llama/llama-3.3-70b-instruct",
]);

const DEFAULT_MODEL_CATALOG = [
  // OpenRouter working budget & $0 free models
  {
    providerKey: "openrouter",
    modelIdentifier: "openai/gpt-4o-mini",
    displayName: "GPT-4o Mini (via OpenRouter)",
    description: "Fast, budget-safe general and coding model with vision and tool support.",
    categories: ["general", "fast", "coding", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: true },
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { inputPer1M: 0.15, outputPer1M: 0.6, source: "configured" },
    isDefault: true,
    sortOrder: 5,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "openrouter/free",
    displayName: "OpenRouter Free Auto-Router",
    description: "Automatically routes to a working $0 free OpenRouter model with tool/vision support.",
    categories: ["general", "fast", "coding", "research", "reasoning", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: true, jsonMode: true },
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 10,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "google/gemma-4-31b-it:free",
    displayName: "Google Gemma 4 31B (Free)",
    description: "Free multimodal Gemma 4 31B model with vision, tool use, and 262K context.",
    categories: ["general", "coding", "research", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: true },
    contextWindow: 262144,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 20,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "google/gemma-4-26b-a4b-it:free",
    displayName: "Google Gemma 4 26B A4B (Free)",
    description: "Fast $0 MoE Gemma 4 model supporting vision, tool calls, and 262K context.",
    categories: ["general", "fast", "coding", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: true },
    contextWindow: 262144,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 30,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "nvidia/nemotron-3-ultra-550b-a55b:free",
    displayName: "NVIDIA Nemotron 3 Ultra (Free)",
    description: "Free 1M-context reasoning and agent orchestration model from NVIDIA.",
    categories: ["reasoning", "research", "coding"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: true, jsonMode: true },
    contextWindow: 1000000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 40,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "nvidia/nemotron-3.5-lightning:free",
    displayName: "NVIDIA Nemotron 3.5 Lightning (Free)",
    description: "High-speed $0 1M-context model tuned for responsive agent and tool workflows.",
    categories: ["general", "fast", "coding"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: false, jsonMode: true },
    contextWindow: 1000000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 50,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "baidu/ernie-5.5-flash-preview:free",
    displayName: "Baidu ERNIE 5.5 Flash (Free)",
    description: "Free 1M-context coding, research, and fast synthesis model with tool calling.",
    categories: ["coding", "research", "general", "fast"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: true, jsonMode: true },
    contextWindow: 1024000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 60,
  },
  {
    providerKey: "openrouter",
    modelIdentifier: "recursive/flint-v1.1:free",
    displayName: "Recursive Flint (Free)",
    description: "Free 262K-context agentic coding and tool-use specialist model.",
    categories: ["coding", "reasoning", "general"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: true, jsonMode: true },
    contextWindow: 262144,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0, outputPer1M: 0, source: "configured" },
    sortOrder: 70,
  },

  // Direct OpenAI models
  {
    providerKey: "openai",
    modelIdentifier: "gpt-4o-mini",
    displayName: "GPT-4o Mini (Direct OpenAI)",
    description: "Direct OpenAI endpoint for low-latency multimodal and tool workflows.",
    categories: ["general", "fast", "coding", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: true },
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { inputPer1M: 0.15, outputPer1M: 0.6, source: "configured" },
    sortOrder: 110,
  },
  {
    providerKey: "openai",
    modelIdentifier: "gpt-4o",
    displayName: "GPT-4o (Direct OpenAI)",
    description: "Direct OpenAI flagship model with vision, tool calling, and structured outputs.",
    categories: ["general", "coding", "research", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: true },
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { inputPer1M: 2.5, outputPer1M: 10.0, source: "configured" },
    sortOrder: 120,
  },
  {
    providerKey: "openai",
    modelIdentifier: "o3-mini",
    displayName: "OpenAI o3-mini (Direct OpenAI)",
    description: "Specialized STEM, algorithmic coding, and multi-step reasoning model.",
    categories: ["reasoning", "coding"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: true, jsonMode: true },
    contextWindow: 200000,
    maxOutputTokens: 32768,
    pricing: { inputPer1M: 1.1, outputPer1M: 4.4, source: "configured" },
    sortOrder: 130,
  },

  // Direct Anthropic models
  {
    providerKey: "anthropic",
    modelIdentifier: "claude-3-5-sonnet-latest",
    displayName: "Claude 3.5 Sonnet (Direct Anthropic)",
    description: "Direct Anthropic model for nuanced analysis, coding, and executive writing.",
    categories: ["general", "coding", "research", "reasoning", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: true, jsonMode: false },
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 3.0, outputPer1M: 15.0, source: "configured" },
    sortOrder: 210,
  },
  {
    providerKey: "anthropic",
    modelIdentifier: "claude-3-5-haiku-latest",
    displayName: "Claude 3.5 Haiku (Direct Anthropic)",
    description: "Rapid Anthropic model optimized for quick responses and light automation.",
    categories: ["general", "fast", "coding"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: false, jsonMode: false },
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0.8, outputPer1M: 4.0, source: "configured" },
    sortOrder: 220,
  },

  // Direct Google Gemini models
  {
    providerKey: "gemini",
    modelIdentifier: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash (Direct Google)",
    description: "High-speed Google Gemini model with massive context and multimodal input.",
    categories: ["general", "fast", "research", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: true, jsonMode: true },
    contextWindow: 1000000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 0.15, outputPer1M: 0.6, source: "configured" },
    sortOrder: 310,
  },
  {
    providerKey: "gemini",
    modelIdentifier: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro (Direct Google)",
    description: "Deep analytical reasoning and long-document synthesis from Google Gemini.",
    categories: ["reasoning", "research", "coding", "multimodal"],
    capabilities: { streaming: true, tools: true, vision: true, reasoning: true, jsonMode: true },
    contextWindow: 1000000,
    maxOutputTokens: 8192,
    pricing: { inputPer1M: 1.25, outputPer1M: 10.0, source: "configured" },
    sortOrder: 320,
  },

  // Open-source / Compatible endpoint default template
  {
    providerKey: "compatible",
    modelIdentifier: "llama3.2",
    displayName: "Custom Open-Source Model",
    description: "Self-hosted or OpenAI-compatible model served at your configured endpoint.",
    categories: ["general", "fast", "coding"],
    capabilities: { streaming: true, tools: true, vision: false, reasoning: false, jsonMode: false },
    contextWindow: 32768,
    maxOutputTokens: 4096,
    pricing: { inputPer1M: null, outputPer1M: null, source: "unknown" },
    sortOrder: 410,
  },
];

// In-memory TTL cache for remote provider model catalogs
const remoteCatalogCache = new Map();

function clearRemoteCatalogCache(providerKey = null) {
  if (providerKey) {
    for (const key of remoteCatalogCache.keys()) {
      if (key.startsWith(`${providerKey}::`)) remoteCatalogCache.delete(key);
    }
  } else {
    remoteCatalogCache.clear();
  }
}

function getRemoteCatalogCacheStats() {
  const entries = [];
  for (const [key, val] of remoteCatalogCache.entries()) {
    entries.push({
      key,
      fetchedAt: val.fetchedAt,
      expiresAt: val.expiresAt,
      count: val.modelIds?.size || 0,
      ok: val.ok,
    });
  }
  return entries;
}

async function fetchRemoteCatalogForProvider(
  organizationId,
  providerKey,
  { forceRefresh = false, ttlMs = config.modelCatalogCacheTtlMs } = {}
) {
  const entry = await getProviderWithCredentials(organizationId, providerKey);
  if (!entry || !entry.adapter || !entry.doc.enabled) {
    return { ok: false, reason: "provider_disabled", modelIds: null, fromCache: false };
  }
  const { creds, adapter } = entry;
  const validation = adapter.validateConfig(creds);
  if (!validation.valid) {
    return { ok: false, reason: "missing_credentials", modelIds: null, fromCache: false };
  }

  const cacheKey = `${providerKey}::${creds.baseUrl || "default"}`;
  const cached = remoteCatalogCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { ...cached, fromCache: true };
  }

  if (typeof adapter.listRemoteModels !== "function") {
    return { ok: false, reason: "remote_listing_unsupported", modelIds: null, fromCache: false };
  }

  try {
    const remoteList = await adapter.listRemoteModels(creds);
    const modelIds = new Set(
      (remoteList || []).map((m) => m.id || m.name).filter(Boolean)
    );
    // Only cache as verified when listRemoteModels actually returned catalog entries
    if (modelIds.size === 0) {
      return { ok: false, reason: "remote_listing_unavailable", modelIds: null, fromCache: false };
    }
    const record = {
      ok: true,
      modelIds,
      fetchedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      fromCache: false,
    };
    remoteCatalogCache.set(cacheKey, record);
    return record;
  } catch (err) {
    return {
      ok: false,
      reason: err.message || "remote_catalog_fetch_failed",
      modelIds: null,
      fromCache: false,
    };
  }
}

async function ensureOrganizationModels(organizationId, options = {}) {
  const repo = db.repo("AIModel");
  const existing = await repo.find({ organizationId: String(organizationId) });

  const highCreditTier = process.env.OPENROUTER_HIGH_CREDIT_ENABLED === "true";

  // Cleanly remove deprecated seeded OpenRouter model IDs and disable high-cost legacy models on low-balance keys
  for (const m of existing) {
    if (m.providerKey !== "openrouter") continue;
    if (DEPRECATED_OPENROUTER_MODEL_IDS.has(m.modelIdentifier)) {
      await repo.deleteOne({ _id: m._id });
    } else if (
      !highCreditTier &&
      LEGACY_HIGH_COST_OPENROUTER_MODEL_IDS.has(m.modelIdentifier) &&
      m.enabled !== false
    ) {
      await repo.updateOne(
        { _id: m._id },
        { enabled: false, availabilityStatus: "disabled", availabilityNote: "Disabled on low-balance tier" }
      );
    }
  }

  const remaining = await repo.find({ organizationId: String(organizationId) });
  const remainingMap = new Map(
    remaining.map((m) => [`${m.providerKey}::${m.modelIdentifier}`, m])
  );

  for (const spec of DEFAULT_MODEL_CATALOG) {
    const key = `${spec.providerKey}::${spec.modelIdentifier}`;
    const existingDoc = remainingMap.get(key);
    if (!existingDoc) {
      await repo.create({
        organizationId: String(organizationId),
        ...spec,
        enabled: true,
        availabilityStatus: "unverified",
        availabilityNote: "",
      });
    } else {
      const patch = {};
      if (spec.capabilities?.tools && !existingDoc.capabilities?.tools) {
        patch.capabilities = { ...(existingDoc.capabilities || {}), tools: true };
      }
      if (
        spec.providerKey === "openrouter" &&
        spec.pricing?.inputPer1M === 0 &&
        existingDoc.enabled === false
      ) {
        patch.enabled = true;
      }
      if (Object.keys(patch).length > 0) {
        await repo.updateOne({ _id: existingDoc._id }, patch);
      }
    }
  }

  return syncModelAvailability(organizationId, options);
}

async function syncModelAvailability(
  organizationId,
  { forceRefresh = false, verifyRemote = true } = {}
) {
  const providers = await listProviders(organizationId);
  const providerMap = new Map(providers.map((p) => [p.providerKey, p]));
  const repo = db.repo("AIModel");
  const models = await repo.find(
    { organizationId: String(organizationId) },
    { sort: { sortOrder: 1 } }
  );

  // Synchronize live remote catalog for OpenRouter (and any remote-listable configured provider)
  const remoteResults = new Map();
  if (verifyRemote) {
    for (const p of providers) {
      if (p.enabled && p.hasCredentials && p.providerKey === "openrouter") {
        const res = await fetchRemoteCatalogForProvider(organizationId, p.providerKey, {
          forceRefresh,
        });
        remoteResults.set(p.providerKey, res);
      }
    }
  }

  for (const model of models) {
    const provider = providerMap.get(model.providerKey);
    let nextStatus = "unavailable";
    let nextNote = "";

    if (!model.enabled || !provider || !provider.enabled) {
      nextStatus = "disabled";
      nextNote = !model.enabled ? "Model disabled" : "Provider disabled";
    } else if (!provider.hasCredentials || provider.status === "missing_credentials") {
      nextStatus = "unavailable";
      nextNote = "Missing provider credentials";
    } else if (provider.status === "error") {
      nextStatus = "unavailable";
      nextNote = provider.lastError || "Provider connection error";
    } else if (model.providerKey === "openrouter") {
      const remote = remoteResults.get("openrouter");
      if (remote?.ok && remote.modelIds) {
        if (remote.modelIds.has(model.modelIdentifier)) {
          nextStatus = "available";
          nextNote = "Verified in live OpenRouter catalog";
        } else {
          nextStatus = "unavailable";
          nextNote = "Model not found in live OpenRouter catalog";
        }
      } else {
        nextStatus = "unverified";
        nextNote = "Configured; live remote catalog verification unavailable";
      }
    } else if (provider.status === "connected") {
      nextStatus = "available";
      nextNote = "Provider connection verified";
    } else {
      nextStatus = "unverified";
      nextNote = "Credentials configured; connection not yet tested";
    }

    if (
      model.availabilityStatus !== nextStatus ||
      model.availabilityNote !== nextNote
    ) {
      await repo.updateOne(
        { _id: model._id },
        { availabilityStatus: nextStatus, availabilityNote: nextNote }
      );
      model.availabilityStatus = nextStatus;
      model.availabilityNote = nextNote;
    }
  }

  return models.map((m) => {
    const prov = providerMap.get(m.providerKey);
    return {
      ...m,
      id: String(m._id),
      providerName: prov?.displayName || m.providerKey,
      providerStatus: prov?.status || "unknown",
      providerConfigured: Boolean(prov && prov.enabled && prov.hasCredentials),
    };
  });
}

async function listModels(organizationId, { includeUnavailable = true, forceRefresh = false } = {}) {
  const models = await ensureOrganizationModels(organizationId, { forceRefresh });
  if (includeUnavailable) return models;
  return models.filter(
    (m) =>
      m.enabled !== false &&
      m.providerConfigured !== false &&
      (m.availabilityStatus === "available" || m.availabilityStatus === "unverified")
  );
}

async function getModelByIdentifier(organizationId, modelIdentifier, providerKey = null) {
  const models = await ensureOrganizationModels(organizationId);
  return (
    models.find(
      (m) =>
        m.modelIdentifier === modelIdentifier &&
        (!providerKey || m.providerKey === providerKey)
    ) || null
  );
}

async function registerCustomModel(organizationId, input) {
  const entry = await getProviderWithCredentials(organizationId, input.providerKey);
  if (!entry) {
    throw new Error(`Unknown provider '${input.providerKey}'`);
  }
  const repo = db.repo("AIModel");
  const existing = await repo.findOne({
    organizationId: String(organizationId),
    providerKey: input.providerKey,
    modelIdentifier: input.modelIdentifier,
  });
  if (existing) {
    throw new Error(
      `Model '${input.modelIdentifier}' is already registered under '${input.providerKey}'.`
    );
  }
  await repo.create({
    organizationId: String(organizationId),
    providerKey: input.providerKey,
    modelIdentifier: input.modelIdentifier.trim(),
    displayName: input.displayName.trim(),
    description: input.description?.trim() || "Custom configured model.",
    categories:
      Array.isArray(input.categories) && input.categories.length
        ? input.categories
        : ["general"],
    capabilities: {
      streaming: input.capabilities?.streaming !== false,
      tools: Boolean(input.capabilities?.tools),
      vision: Boolean(input.capabilities?.vision),
      reasoning: Boolean(input.capabilities?.reasoning),
      jsonMode: Boolean(input.capabilities?.jsonMode),
    },
    contextWindow: input.contextWindow ? Number(input.contextWindow) : null,
    maxOutputTokens: input.maxOutputTokens ? Number(input.maxOutputTokens) : 4096,
    pricing: {
      inputPer1M: input.inputPer1M != null ? Number(input.inputPer1M) : null,
      outputPer1M: input.outputPer1M != null ? Number(input.outputPer1M) : null,
      source: input.inputPer1M != null ? "configured" : "unknown",
    },
    enabled: true,
    isDefault: false,
    sortOrder: 500,
    availabilityStatus: "unverified",
  });
  return syncModelAvailability(organizationId, { forceRefresh: true });
}

async function setDefaultModel(organizationId, providerKey, modelIdentifier) {
  const models = await ensureOrganizationModels(organizationId);
  const target = models.find(
    (m) => m.providerKey === providerKey && m.modelIdentifier === modelIdentifier
  );
  if (!target) {
    throw new Error("Target model not found.");
  }
  if (
    target.availabilityStatus === "unavailable" ||
    target.availabilityStatus === "disabled"
  ) {
    throw new Error("Cannot set an unavailable or disabled model as default.");
  }
  const repo = db.repo("AIModel");
  for (const m of models) {
    if (m.isDefault) {
      await repo.updateOne({ _id: m._id }, { isDefault: false });
    }
  }
  await repo.updateOne({ _id: target._id }, { isDefault: true });
  await db.repo("OrganizationSettings").findOneAndUpdate(
    { organizationId: String(organizationId) },
    { defaultProviderKey: providerKey, defaultModelId: modelIdentifier },
    { upsert: true }
  );
  return syncModelAvailability(organizationId);
}

// Bounded in-memory performance cache (providerKey::modelIdentifier -> { calls, errors, avgLatencyMs })
const modelPerfCache = new Map();
const MAX_PERF_ENTRIES = 200;

function recordModelPerf(providerKey, modelIdentifier, { ok = true, latencyMs = 0 } = {}) {
  if (!providerKey || !modelIdentifier) return;
  const key = `${providerKey}::${modelIdentifier}`;
  if (!modelPerfCache.has(key) && modelPerfCache.size >= MAX_PERF_ENTRIES) {
    const oldestKey = modelPerfCache.keys().next().value;
    if (oldestKey) modelPerfCache.delete(oldestKey);
  }
  const prev = modelPerfCache.get(key) || { calls: 0, errors: 0, avgLatencyMs: 0 };
  const calls = prev.calls + 1;
  const errors = prev.errors + (ok ? 0 : 1);
  const safeLatency = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
  const avgLatencyMs = Math.round((prev.avgLatencyMs * prev.calls + safeLatency) / calls);
  modelPerfCache.set(key, { calls, errors, avgLatencyMs });
}

function getBlendedRatePer1M(model) {
  const inRate = model?.pricing?.inputPer1M;
  const outRate = model?.pricing?.outputPer1M;
  if (typeof inRate !== "number" || typeof outRate !== "number") return null;
  return (inRate + outRate * 2) / 3;
}

function scoreModelCandidate(
  model,
  {
    preferredCategory = "general",
    requiresTools = false,
    requiresReasoning = false,
    preferLowCost = false,
    recentStats = null,
  } = {}
) {
  let score = 0;

  // 1. Provider & catalog verification health
  if (model.availabilityStatus === "available") score += 40;
  else if (model.availabilityStatus === "unverified") score += 10;
  if (model.providerStatus === "connected") score += 15;

  // 2. Task-category fit
  const cats = Array.isArray(model.categories) ? model.categories : [];
  if (cats.includes(preferredCategory)) score += 35;
  else if (cats.includes("general")) score += 8;

  const isHeavyTask =
    requiresReasoning ||
    requiresTools ||
    ["reasoning", "coding", "research"].includes(preferredCategory);

  // 3. Capability strength & cost-efficiency balance
  if (isHeavyTask) {
    if (model.capabilities?.reasoning) score += 18;
    if (model.contextWindow >= 200000) score += 8;
  }

  const blended = getBlendedRatePer1M(model);
  if (blended !== null) {
    if (preferLowCost || preferredCategory === "fast" || !isHeavyTask) {
      score += Math.max(-20, 30 - blended * 8);
    } else {
      score += Math.max(0, 10 - blended * 0.8);
    }
  }

  if (model.isDefault) {
    score += preferLowCost || !isHeavyTask ? 12 : 5;
  }
  if (
    (preferLowCost || !isHeavyTask) &&
    model.modelIdentifier === "openai/gpt-4o-mini"
  ) {
    score += 6;
  }

  // 4. Rolling in-memory latency / reliability penalty or bonus (zero DB queries)
  const perf =
    recentStats?.get(`${model.providerKey}::${model.modelIdentifier}`) ||
    modelPerfCache.get(`${model.providerKey}::${model.modelIdentifier}`);
  if (perf && perf.calls > 0) {
    const errorRate = perf.errors / perf.calls;
    score -= errorRate * 45;
    if (perf.avgLatencyMs > 0) {
      score += Math.max(-15, 8 - perf.avgLatencyMs / 2500);
    }
  }

  return score;
}

async function selectAutomaticModel(
  organizationId,
  {
    preferredCategory = "general",
    requiresVision = false,
    requiresTools = false,
    requiresReasoning = false,
    estimatedPromptTokens = 0,
    preferLowCost = false,
    modelsOverride = null,
    recentStats = null,
  } = {}
) {
  const usable = Array.isArray(modelsOverride)
    ? modelsOverride.filter(
        (m) => m.availabilityStatus === "available" || m.availabilityStatus === "unverified"
      )
    : await listModels(organizationId, { includeUnavailable: false });
  if (!usable.length) return null;

  const verifiedPool = usable.filter((m) => m.availabilityStatus === "available");
  const basePool = verifiedPool.length ? verifiedPool : usable;

  const filtered = basePool.filter((m) => {
    if (requiresVision && !m.capabilities?.vision) return false;
    if (requiresTools && !m.capabilities?.tools) return false;
    if (requiresReasoning && !m.capabilities?.reasoning) return false;
    if (
      estimatedPromptTokens > 0 &&
      typeof m.contextWindow === "number" &&
      m.contextWindow > 0 &&
      m.contextWindow < estimatedPromptTokens
    ) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    return null;
  }

  // When preferLowCost is requested for simple non-reasoning prompts, keep high-cost models out of selection
  let candidatesPool = filtered;
  if (preferLowCost && !requiresReasoning) {
    const budgetMatches = filtered.filter((m) => {
      const rate = getBlendedRatePer1M(m);
      return rate !== null && rate <= 1.0;
    });
    if (budgetMatches.length > 0) {
      candidatesPool = budgetMatches;
    }
  }

  const ranked = [...candidatesPool].sort((a, b) => {
    const scoreDiff =
      scoreModelCandidate(b, {
        preferredCategory,
        requiresTools,
        requiresReasoning,
        preferLowCost,
        recentStats,
      }) -
      scoreModelCandidate(a, {
        preferredCategory,
        requiresTools,
        requiresReasoning,
        preferLowCost,
        recentStats,
      });
    if (scoreDiff !== 0) return scoreDiff;
    const orderDiff = (a.sortOrder || 100) - (b.sortOrder || 100);
    if (orderDiff !== 0) return orderDiff;
    return String(a.modelIdentifier).localeCompare(String(b.modelIdentifier));
  });

  return ranked[0];
}

function getAvailableCategories(models) {
  const activeCategories = new Set();
  for (const m of models) {
    if (m.availabilityStatus === "available" || m.availabilityStatus === "unverified") {
      for (const c of m.categories || []) {
        activeCategories.add(c);
      }
    }
  }
  return Array.from(activeCategories).map((key) => ({
    key,
    label: CATEGORY_LABELS[key] || key,
  }));
}

module.exports = {
  CATEGORY_LABELS,
  ensureOrganizationModels,
  syncModelAvailability,
  fetchRemoteCatalogForProvider,
  clearRemoteCatalogCache,
  getRemoteCatalogCacheStats,
  listModels,
  getModelByIdentifier,
  registerCustomModel,
  setDefaultModel,
  selectAutomaticModel,
  scoreModelCandidate,
  recordModelPerf,
  getAvailableCategories,
};
