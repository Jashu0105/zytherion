const MAX_COMPACTION_SUMMARY_CHARS = 1500;
const RECENT_VERBATIM_COUNT = 6;

const CONSTRAINT_RE =
  /\b(must|always|never|only|constraint|require|required|codename|password|format|schema|strict|exact|keep|avoid|metric|json)\b/i;

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(m?.content || "") + 6;
  }
  return total;
}

function extractDigestLine(msg) {
  const role = msg.role === "assistant" ? "A" : "U";
  const raw = String(msg.content || "").replace(/\s+/g, " ").trim();
  if (!raw && !(msg.attachments?.length) && !(msg.executionSummary?.toolsUsed?.length)) {
    return "";
  }

  const parts = [];
  if (raw) {
    const isConstraint = role === "U" && CONSTRAINT_RE.test(raw);
    const maxLen = isConstraint ? 220 : 120;
    parts.push(`${role}: ${raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw}`);
  }
  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
    parts.push(`[files: ${msg.attachments.map((a) => a.filename).filter(Boolean).join(", ")}]`);
  }
  const toolsUsed = msg.executionSummary?.toolsUsed;
  if (Array.isArray(toolsUsed) && toolsUsed.length > 0) {
    const toolNotes = toolsUsed
      .map((t) => `${t.id || t.tool}:${t.status}`)
      .slice(0, 3)
      .join(", ");
    parts.push(`[tools: ${toolNotes}]`);
  }
  return parts.join(" ");
}

function boundCompactionSummary(lines = []) {
  const filtered = lines.filter(Boolean);
  if (filtered.length === 0) return "";
  // Always keep early pinned constraint lines (index 0..2) plus most recent lines within 1500 chars
  let result = filtered.join("\n");
  if (result.length <= MAX_COMPACTION_SUMMARY_CHARS) return result;

  const head = filtered.slice(0, Math.min(2, filtered.length));
  const tail = [];
  const headText = head.join("\n");
  let budget = MAX_COMPACTION_SUMMARY_CHARS - headText.length - 25;

  for (let i = filtered.length - 1; i >= head.length; i--) {
    const line = filtered[i];
    if (line.length + 1 <= budget) {
      tail.unshift(line);
      budget -= line.length + 1;
    } else {
      break;
    }
  }

  const combined = tail.length
    ? `${headText}\n[...earlier turns...]\n${tail.join("\n")}`
    : headText.slice(0, MAX_COMPACTION_SUMMARY_CHARS);

  return combined.slice(0, MAX_COMPACTION_SUMMARY_CHARS);
}

function buildExtractiveSummary({ existingSummary = "", newlyAgedMessages = [] }) {
  const baseLines = existingSummary
    ? String(existingSummary)
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && l !== "[...earlier turns...]")
    : [];
  const newLines = newlyAgedMessages.map(extractDigestLine).filter(Boolean);
  return boundCompactionSummary([...baseLines, ...newLines]);
}

async function prepareCompactedHistory({
  conversation = null,
  historyMessages = [],
  systemPromptBase = "",
  userMessage = "",
  maxHistory = 16,
  contextWindow = 128000,
  persistMetadataFn = null,
} = {}) {
  const safeWindow = Number(contextWindow) > 1000 ? Number(contextWindow) : 128000;
  const pressureBudget = Math.floor(safeWindow * 0.65);
  const messageThreshold = Math.max(RECENT_VERBATIM_COUNT, Math.floor(maxHistory * 1.5));

  const totalEstimatedTokens =
    estimateTokens(systemPromptBase) +
    estimateMessagesTokens(historyMessages) +
    estimateTokens(userMessage);

  const shouldCompact =
    historyMessages.length > RECENT_VERBATIM_COUNT &&
    (historyMessages.length > messageThreshold || totalEstimatedTokens > pressureBudget);

  if (!shouldCompact) {
    return {
      compacted: false,
      compactionSummary: conversation?.metadata?.compactionSummary || "",
      messagesForHistory: historyMessages.slice(-maxHistory),
      estimatedTokens: totalEstimatedTokens,
    };
  }

  const cutoffIndex = historyMessages.length - RECENT_VERBATIM_COUNT;
  const olderMessages = historyMessages.slice(0, cutoffIndex);
  const recentMessages = historyMessages.slice(cutoffIndex);
  const lastOlder = olderMessages[olderMessages.length - 1];
  const lastOlderId = lastOlder ? String(lastOlder._id || lastOlder.id || cutoffIndex) : null;

  const meta = conversation?.metadata || {};
  let summary = meta.compactionSummary || "";
  const prevCount = Number(meta.compactedCount) || 0;

  const checkpointCurrent =
    Boolean(summary) &&
    meta.compactedUpToMessageId === lastOlderId &&
    prevCount === olderMessages.length;

  if (!checkpointCurrent) {
    const startIdx = prevCount > 0 && prevCount < olderMessages.length ? prevCount : 0;
    const baseSummary = startIdx > 0 ? summary : "";
    const newlyAged = olderMessages.slice(startIdx);
    summary = buildExtractiveSummary({
      existingSummary: baseSummary,
      newlyAgedMessages: newlyAged,
    });

    if (typeof persistMetadataFn === "function" && summary) {
      await persistMetadataFn({
        ...(meta || {}),
        compactionSummary: summary,
        compactedUpToMessageId: lastOlderId,
        compactedCount: olderMessages.length,
        compactedAt: new Date().toISOString(),
      });
    }
  }

  return {
    compacted: true,
    compactionSummary: summary,
    compactedUpToMessageId: lastOlderId,
    compactedCount: olderMessages.length,
    messagesForHistory: recentMessages,
    estimatedTokens:
      estimateTokens(systemPromptBase) +
      estimateTokens(summary) +
      estimateMessagesTokens(recentMessages) +
      estimateTokens(userMessage),
  };
}

module.exports = {
  MAX_COMPACTION_SUMMARY_CHARS,
  RECENT_VERBATIM_COUNT,
  estimateTokens,
  estimateMessagesTokens,
  buildExtractiveSummary,
  prepareCompactedHistory,
};
