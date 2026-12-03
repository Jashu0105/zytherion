const { db } = require("../db/database");

function computeEstimatedCost(modelMeta, usage) {
  if (!usage || usage.tokenSource !== "provider_reported") {
    return { estimatedCostUsd: null, costType: "unavailable" };
  }
  const pricing = modelMeta?.pricing;
  if (
    !pricing ||
    typeof pricing.inputPer1M !== "number" ||
    typeof pricing.outputPer1M !== "number"
  ) {
    return { estimatedCostUsd: null, costType: "unavailable" };
  }
  const inCost = ((usage.inputTokens || 0) / 1_000_000) * pricing.inputPer1M;
  const outCost = ((usage.outputTokens || 0) / 1_000_000) * pricing.outputPer1M;
  const total = Number((inCost + outCost).toFixed(8));
  return { estimatedCostUsd: total, costType: "estimated" };
}

async function recordUsage({
  organizationId,
  userId,
  conversationId = null,
  messageId = null,
  agentId = null,
  providerKey,
  modelId,
  requestedModelId = null,
  fallbackUsed = false,
  usage = {},
  modelMeta = null,
  latencyMs = 0,
  status = "success",
  errorCode = null,
}) {
  const { estimatedCostUsd, costType } =
    status === "error"
      ? { estimatedCostUsd: null, costType: "unavailable" }
      : computeEstimatedCost(modelMeta, usage);

  const record = await db.repo("UsageRecord").create({
    organizationId: String(organizationId),
    userId: String(userId),
    conversationId: conversationId ? String(conversationId) : null,
    messageId: messageId ? String(messageId) : null,
    agentId: agentId ? String(agentId) : null,
    providerKey,
    modelId,
    requestedModelId: requestedModelId || modelId,
    fallbackUsed: Boolean(fallbackUsed),
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : null,
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : null,
    totalTokens: typeof usage.totalTokens === "number" ? usage.totalTokens : null,
    tokenSource: usage.tokenSource === "provider_reported" ? "provider_reported" : "unavailable",
    estimatedCostUsd,
    costType,
    latencyMs: Math.max(0, Math.round(latencyMs)),
    status,
    errorCode,
  });

  return record;
}

async function getUsageSummary(organizationId, { userId = null, days = 30 } = {}) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const filter = { organizationId: String(organizationId) };
  if (userId) filter.userId = String(userId);

  const allRecords = await db.repo("UsageRecord").find(filter, { sort: { createdAt: -1 } });
  const records = allRecords.filter((r) => !r.createdAt || r.createdAt >= since);

  let totalRequests = records.length;
  let successRequests = 0;
  let fallbackRequests = 0;
  let errorRequests = 0;
  let measuredInputTokens = 0;
  let measuredOutputTokens = 0;
  let measuredTotalTokens = 0;
  let requestsWithReportedTokens = 0;
  let estimatedCostUsd = 0;
  let requestsWithEstimatedCost = 0;
  let totalLatencyMs = 0;

  const byModelMap = new Map();
  const byProviderMap = new Map();

  for (const r of records) {
    if (r.status === "success") successRequests += 1;
    else if (r.status === "fallback_success") {
      successRequests += 1;
      fallbackRequests += 1;
    } else errorRequests += 1;

    totalLatencyMs += r.latencyMs || 0;

    if (r.tokenSource === "provider_reported") {
      requestsWithReportedTokens += 1;
      measuredInputTokens += r.inputTokens || 0;
      measuredOutputTokens += r.outputTokens || 0;
      measuredTotalTokens += r.totalTokens || (r.inputTokens || 0) + (r.outputTokens || 0);
    }

    if (r.costType === "estimated" && typeof r.estimatedCostUsd === "number") {
      requestsWithEstimatedCost += 1;
      estimatedCostUsd += r.estimatedCostUsd;
    }

    const modelKey = `${r.providerKey}::${r.modelId}`;
    const mAgg = byModelMap.get(modelKey) || {
      providerKey: r.providerKey,
      modelId: r.modelId,
      requests: 0,
      errors: 0,
      fallbacks: 0,
      measuredInputTokens: 0,
      measuredOutputTokens: 0,
      estimatedCostUsd: 0,
      avgLatencyMs: 0,
      _latencySum: 0,
    };
    mAgg.requests += 1;
    if (r.status === "error") mAgg.errors += 1;
    if (r.fallbackUsed) mAgg.fallbacks += 1;
    if (r.tokenSource === "provider_reported") {
      mAgg.measuredInputTokens += r.inputTokens || 0;
      mAgg.measuredOutputTokens += r.outputTokens || 0;
    }
    if (r.costType === "estimated" && typeof r.estimatedCostUsd === "number") {
      mAgg.estimatedCostUsd = Number((mAgg.estimatedCostUsd + r.estimatedCostUsd).toFixed(8));
    }
    mAgg._latencySum += r.latencyMs || 0;
    mAgg.avgLatencyMs = Math.round(mAgg._latencySum / mAgg.requests);
    byModelMap.set(modelKey, mAgg);

    const pAgg = byProviderMap.get(r.providerKey) || {
      providerKey: r.providerKey,
      requests: 0,
      errors: 0,
      measuredTokens: 0,
      estimatedCostUsd: 0,
    };
    pAgg.requests += 1;
    if (r.status === "error") pAgg.errors += 1;
    if (r.tokenSource === "provider_reported") {
      pAgg.measuredTokens += r.totalTokens || (r.inputTokens || 0) + (r.outputTokens || 0);
    }
    if (r.costType === "estimated" && typeof r.estimatedCostUsd === "number") {
      pAgg.estimatedCostUsd = Number((pAgg.estimatedCostUsd + r.estimatedCostUsd).toFixed(8));
    }
    byProviderMap.set(r.providerKey, pAgg);
  }

  return {
    windowDays: days,
    totals: {
      requests: totalRequests,
      successfulRequests: successRequests,
      fallbackRequests,
      errorRequests,
      avgLatencyMs: totalRequests ? Math.round(totalLatencyMs / totalRequests) : 0,
      measuredUsage: {
        requestsWithReportedTokens,
        inputTokens: measuredInputTokens,
        outputTokens: measuredOutputTokens,
        totalTokens: measuredTotalTokens,
        note: "Measured directly from provider API usage payloads; unmeasured requests are not estimated.",
      },
      estimatedCost: {
        requestsWithEstimatedCost,
        totalUsd: Number(estimatedCostUsd.toFixed(6)),
        note: "Estimated from provider-reported token counts multiplied by configured model rates.",
      },
    },
    byProvider: Array.from(byProviderMap.values()),
    byModel: Array.from(byModelMap.values()).map(({ _latencySum, ...rest }) => rest),
    recentRecords: records.slice(0, 50),
  };
}

module.exports = {
  computeEstimatedCost,
  recordUsage,
  getUsageSummary,
};
