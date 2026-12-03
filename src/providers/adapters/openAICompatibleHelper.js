const axios = require("axios");
const {
  classifyHttpError,
  ProviderError,
  createAbortError,
  isAbortError,
  attachStreamAbort,
} = require("../baseAdapter");

/**
 * When Axios uses responseType: "stream", HTTP error payloads arrive as an unconsumed stream.
 * Reads and parses the error body safely (up to 16KB) so classifyHttpError receives real upstream details.
 */
async function hydrateAxiosStreamError(err) {
  const data = err?.response?.data;
  if (!data || typeof data.on !== "function") return err;
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of data) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total <= 16384) chunks.push(buf);
      if (total > 16384) break;
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    try {
      err.response.data = JSON.parse(raw);
    } catch {
      err.response.data = { message: raw };
    }
  } catch {
    // keep original error if stream read fails
  }
  return err;
}

function buildOpenAIMessages({ systemPrompt, messages = [], images = [] }) {
  const formatted = [];
  if (systemPrompt) {
    formatted.push({ role: "system", content: systemPrompt });
  }
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLastUser = i === messages.length - 1 && msg.role === "user";
    if (isLastUser && images.length > 0) {
      const parts = [{ type: "text", text: msg.content }];
      for (const img of images) {
        if (img.dataUrl) {
          parts.push({ type: "image_url", image_url: { url: img.dataUrl } });
        }
      }
      formatted.push({ role: "user", content: parts });
    } else if (msg.tool_calls) {
      formatted.push({ role: "assistant", content: msg.content || null, tool_calls: msg.tool_calls });
    } else if (msg.role === "tool") {
      formatted.push({ role: "tool", tool_call_id: msg.tool_call_id, content: msg.content });
    } else {
      formatted.push({ role: msg.role, content: msg.content });
    }
  }
  return formatted;
}

function normalizeOpenAIUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      tokenSource: "unavailable",
    };
  }
  const inputTokens =
    typeof rawUsage.prompt_tokens === "number" ? rawUsage.prompt_tokens : null;
  const outputTokens =
    typeof rawUsage.completion_tokens === "number" ? rawUsage.completion_tokens : null;
  const totalTokens =
    typeof rawUsage.total_tokens === "number"
      ? rawUsage.total_tokens
      : inputTokens != null && outputTokens != null
      ? inputTokens + outputTokens
      : null;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    tokenSource: inputTokens != null || outputTokens != null ? "provider_reported" : "unavailable",
  };
}

function resolveBoundedMaxTokens(requestedMaxTokens, providerKey) {
  const parsed = Number(requestedMaxTokens);
  const base = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1500;
  return providerKey === "openrouter" ? Math.min(base, 1500) : base;
}

async function openAICompatibleGenerate({
  providerKey,
  baseUrl,
  headers,
  request,
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const payload = {
    model: request.modelIdentifier,
    messages: buildOpenAIMessages(request),
    temperature: request.temperature ?? 0.6,
    max_tokens: resolveBoundedMaxTokens(request.maxTokens, providerKey),
    stream: false,
  };
  if (request.tools?.length && request.useTools !== false) {
    payload.tools = request.tools;
  }

  const signal = request.signal || null;
  if (signal?.aborted) {
    throw createAbortError(providerKey, signal.reason, signal);
  }

  try {
    const response = await axios.post(endpoint, payload, {
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      timeout: request.timeoutMs || 60000,
      ...(signal ? { signal } : {}),
    });
    const choice = response.data?.choices?.[0];
    const message = choice?.message;
    if (!message || (!message.content && !message.tool_calls?.length)) {
      throw new ProviderError({
        providerKey,
        code: "empty_response",
        statusCode: 502,
        recoverable: true,
        publicMessage: `Provider '${providerKey}' returned an empty completion.`,
      });
    }
    return {
      content: message.content || "",
      toolCalls: message.tool_calls || [],
      finishReason: choice.finish_reason || "stop",
      usage: normalizeOpenAIUsage(response.data?.usage),
    };
  } catch (err) {
    throw classifyHttpError(providerKey, err, signal);
  }
}

async function openAICompatibleStream({
  providerKey,
  baseUrl,
  headers,
  request,
  onChunk,
}) {
  const signal = request.signal || null;
  if (signal?.aborted) {
    throw createAbortError(providerKey, signal.reason, signal);
  }

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const payload = {
    model: request.modelIdentifier,
    messages: buildOpenAIMessages(request),
    temperature: request.temperature ?? 0.6,
    max_tokens: resolveBoundedMaxTokens(request.maxTokens, providerKey),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.tools?.length && request.useTools !== false) {
    payload.tools = request.tools;
  }

  let response;
  try {
    response = await axios.post(endpoint, payload, {
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      responseType: "stream",
      timeout: request.timeoutMs || 90000,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw createAbortError(providerKey, err, signal);
    }
    await hydrateAxiosStreamError(err);
    // Some OpenAI-compatible servers reject stream_options; retry once without stream_options if 400
    if (err.response?.status === 400 && payload.stream_options) {
      delete payload.stream_options;
      try {
        response = await axios.post(endpoint, payload, {
          headers: { "Content-Type": "application/json", ...headers },
          responseType: "stream",
          timeout: request.timeoutMs || 90000,
          ...(signal ? { signal } : {}),
        });
      } catch (retryErr) {
        if (isAbortError(retryErr, signal)) {
          throw createAbortError(providerKey, retryErr, signal);
        }
        await hydrateAxiosStreamError(retryErr);
        throw classifyHttpError(providerKey, retryErr, signal);
      }
    } else {
      throw classifyHttpError(providerKey, err, signal);
    }
  }

  return new Promise((resolve, reject) => {
    let buffer = "";
    let fullContent = "";
    let finishReason = "stop";
    let streamUpstreamError = null;
    let settled = false;
    let cleanupAbort = () => {};
    let usage = {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      tokenSource: "unavailable",
    };
    const toolCallMap = new Map();

    const finishReject = (errObj) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(errObj);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolve(val);
    };

    cleanupAbort = attachStreamAbort(response.data, signal, providerKey, finishReject);
    if (settled) return;

    response.data.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr);
          if (parsed.error) {
            streamUpstreamError = new ProviderError({
              providerKey,
              code: parsed.error.code || "stream_upstream_error",
              providerErrorCode: parsed.error.code || null,
              statusCode: Number(parsed.error.code) || 502,
              httpStatus: Number(parsed.error.code) || 502,
              recoverable: true,
              publicMessage: `Provider '${providerKey}' stream error: ${parsed.error.message || "Upstream error"}`,
              sanitizedMessage: parsed.error.message || "",
            });
            continue;
          }
          if (parsed.usage) {
            usage = normalizeOpenAIUsage(parsed.usage);
          }
          const choice = parsed.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || {};
          if (delta.content) {
            fullContent += delta.content;
            onChunk?.({ type: "delta", text: delta.content });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallMap.get(idx) || {
                id: tc.id || `call_${idx}`,
                type: "function",
                function: { name: "", arguments: "" },
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.function.name += tc.function.name;
              if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
              toolCallMap.set(idx, existing);
            }
          }
        } catch {
          // Ignore malformed SSE comment or partial JSON line
        }
      }
    });

    response.data.on("end", () => {
      if (signal?.aborted) {
        finishReject(createAbortError(providerKey, signal.reason, signal));
        return;
      }
      if (streamUpstreamError && !fullContent) {
        finishReject(streamUpstreamError);
        return;
      }
      const toolCalls = Array.from(toolCallMap.values());
      if (!fullContent && toolCalls.length === 0) {
        finishReject(
          new ProviderError({
            providerKey,
            code: "empty_stream",
            statusCode: 502,
            recoverable: true,
            publicMessage: `Provider '${providerKey}' ended stream without output.`,
          })
        );
        return;
      }
      finishResolve({
        content: fullContent,
        toolCalls,
        finishReason,
        usage,
      });
    });

    response.data.on("close", () => {
      if (!settled && signal?.aborted) {
        finishReject(createAbortError(providerKey, signal.reason, signal));
      }
    });

    response.data.on("error", (streamErr) => {
      finishReject(classifyHttpError(providerKey, streamErr, signal));
    });
  });
}

module.exports = {
  openAICompatibleGenerate,
  openAICompatibleStream,
  normalizeOpenAIUsage,
};
