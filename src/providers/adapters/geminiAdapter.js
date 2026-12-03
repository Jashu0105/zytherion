const axios = require("axios");
const {
  BaseProviderAdapter,
  classifyHttpError,
  ProviderError,
  createAbortError,
  attachStreamAbort,
} = require("../baseAdapter");

class GeminiAdapter extends BaseProviderAdapter {
  constructor() {
    super("gemini", "Google Gemini");
  }

  _parseJsonObject(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : { value: parsed };
      } catch {
        return { result: raw };
      }
    }
    return {};
  }

  _buildTools(tools = []) {
    if (!Array.isArray(tools) || tools.length === 0) return [];
    const functionDeclarations = tools
      .filter((t) => t?.function?.name)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || "",
        parameters: t.function.parameters || { type: "object", properties: {} },
      }));
    return functionDeclarations.length > 0 ? [{ functionDeclarations }] : [];
  }

  _buildContents(messages = [], images = []) {
    const contents = [];
    const callIdToName = new Map();

    const pushMerged = (role, parts) => {
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts = [...prev.parts, ...parts];
      } else {
        contents.push({ role, parts });
      }
    };

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === "system") continue;

      if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const parts = [];
        if (msg.content) parts.push({ text: msg.content });
        for (const tc of msg.tool_calls) {
          const fnName = tc.function?.name || "unknown_tool";
          if (tc.id) callIdToName.set(tc.id, fnName);
          parts.push({
            functionCall: {
              name: fnName,
              args: this._parseJsonObject(tc.function?.arguments),
            },
          });
        }
        pushMerged("model", parts);
        continue;
      }

      if (msg.role === "tool") {
        const fnName = msg.name || callIdToName.get(msg.tool_call_id) || "unknown_tool";
        const respVal =
          typeof msg.content === "string"
            ? (() => {
                try {
                  const parsed = JSON.parse(msg.content);
                  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                    ? parsed
                    : { result: msg.content };
                } catch {
                  return { result: msg.content };
                }
              })()
            : this._parseJsonObject(msg.content);
        pushMerged("user", [
          {
            functionResponse: {
              name: fnName,
              response: respVal,
            },
          },
        ]);
        continue;
      }

      const role = msg.role === "assistant" ? "model" : "user";
      const parts = [{ text: msg.content || "" }];
      const isLastUser = i === messages.length - 1 && role === "user";
      if (isLastUser && images.length > 0) {
        for (const img of images) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(img.dataUrl || "");
          if (match) {
            parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
          }
        }
      }
      pushMerged(role, parts);
    }
    return contents;
  }

  async checkConnection({ apiKey, baseUrl, signal = null }) {
    const root = (baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    try {
      const res = await axios.get(`${root}/models?key=${encodeURIComponent(apiKey)}`, {
        timeout: 8000,
        ...(signal ? { signal } : {}),
      });
      return {
        ok: true,
        status: "connected",
        modelCount: res.data?.models?.length || 0,
      };
    } catch (err) {
      const classified = classifyHttpError(this.providerKey, err, signal);
      return { ok: false, status: "error", error: classified.publicMessage };
    }
  }

  async generate(credentials, request) {
    const signal = request?.signal || credentials?.signal || null;
    if (signal?.aborted) {
      throw createAbortError(this.providerKey, signal.reason, signal);
    }

    const root = (credentials.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const modelPath = request.modelIdentifier.startsWith("models/")
      ? request.modelIdentifier
      : `models/${request.modelIdentifier}`;
    const url = `${root}/${modelPath}:generateContent?key=${encodeURIComponent(credentials.apiKey)}`;
    const payload = {
      contents: this._buildContents(request.messages, request.images),
      generationConfig: {
        temperature: request.temperature ?? 0.6,
        maxOutputTokens: request.maxTokens ?? 2048,
      },
    };
    if (request.systemPrompt) {
      payload.systemInstruction = { parts: [{ text: request.systemPrompt }] };
    }
    const mappedTools =
      request.tools?.length && request.useTools !== false ? this._buildTools(request.tools) : [];
    if (mappedTools.length > 0) {
      payload.tools = mappedTools;
    }

    try {
      const res = await axios.post(url, payload, {
        timeout: request.timeoutMs || 60000,
        ...(signal ? { signal } : {}),
      });
      const candidate = res.data?.candidates?.[0];
      const parts = candidate?.content?.parts || [];
      const text = parts.map((p) => p.text || "").join("");
      const toolCalls = parts
        .filter((p) => p.functionCall && p.functionCall.name)
        .map((p, idx) => ({
          id: `gemini_call_${idx}`,
          type: "function",
          function: {
            name: p.functionCall.name,
            arguments: JSON.stringify(
              p.functionCall.args && typeof p.functionCall.args === "object"
                ? p.functionCall.args
                : {}
            ),
          },
        }));

      if (!text && toolCalls.length === 0) {
        throw new ProviderError({
          providerKey: this.providerKey,
          code: "empty_response",
          statusCode: 502,
          recoverable: true,
          publicMessage: "Google Gemini returned an empty completion.",
        });
      }
      const meta = res.data?.usageMetadata;
      const inputTokens = typeof meta?.promptTokenCount === "number" ? meta.promptTokenCount : null;
      const outputTokens = typeof meta?.candidatesTokenCount === "number" ? meta.candidatesTokenCount : null;
      const totalTokens = typeof meta?.totalTokenCount === "number" ? meta.totalTokenCount : null;
      return {
        content: text,
        toolCalls,
        finishReason: candidate?.finishReason || (toolCalls.length ? "tool_calls" : "STOP"),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens,
          tokenSource: inputTokens != null || outputTokens != null ? "provider_reported" : "unavailable",
        },
      };
    } catch (err) {
      throw classifyHttpError(this.providerKey, err, signal);
    }
  }

  async stream(credentials, request, onChunk) {
    const signal = request?.signal || credentials?.signal || null;
    if (signal?.aborted) {
      throw createAbortError(this.providerKey, signal.reason, signal);
    }

    const root = (credentials.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const modelPath = request.modelIdentifier.startsWith("models/")
      ? request.modelIdentifier
      : `models/${request.modelIdentifier}`;
    const url = `${root}/${modelPath}:streamGenerateContent?alt=sse&key=${encodeURIComponent(credentials.apiKey)}`;
    const payload = {
      contents: this._buildContents(request.messages, request.images),
      generationConfig: {
        temperature: request.temperature ?? 0.6,
        maxOutputTokens: request.maxTokens ?? 2048,
      },
    };
    if (request.systemPrompt) {
      payload.systemInstruction = { parts: [{ text: request.systemPrompt }] };
    }
    const mappedTools =
      request.tools?.length && request.useTools !== false ? this._buildTools(request.tools) : [];
    if (mappedTools.length > 0) {
      payload.tools = mappedTools;
    }

    let response;
    try {
      response = await axios.post(url, payload, {
        responseType: "stream",
        timeout: request.timeoutMs || 90000,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      throw classifyHttpError(this.providerKey, err, signal);
    }

    return new Promise((resolve, reject) => {
      let buffer = "";
      let fullContent = "";
      let inputTokens = null;
      let outputTokens = null;
      let totalTokens = null;
      let finishReason = "STOP";
      let settled = false;
      let cleanupAbort = () => {};
      const toolCalls = [];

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

      cleanupAbort = attachStreamAbort(response.data, signal, this.providerKey, finishReject);
      if (settled) return;

      response.data.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const dataStr = trimmed.slice(5).trim();
          try {
            const evt = JSON.parse(dataStr);
            const candidate = evt.candidates?.[0];
            const parts = candidate?.content?.parts || [];
            const chunkText = parts.map((p) => p.text || "").join("");
            if (chunkText) {
              fullContent += chunkText;
              onChunk?.({ type: "delta", text: chunkText });
            }
            for (const p of parts) {
              if (p.functionCall && p.functionCall.name) {
                toolCalls.push({
                  id: `gemini_call_${toolCalls.length}`,
                  type: "function",
                  function: {
                    name: p.functionCall.name,
                    arguments: JSON.stringify(
                      p.functionCall.args && typeof p.functionCall.args === "object"
                        ? p.functionCall.args
                        : {}
                    ),
                  },
                });
              }
            }
            if (candidate?.finishReason) finishReason = candidate.finishReason;
            if (evt.usageMetadata) {
              inputTokens = evt.usageMetadata.promptTokenCount ?? inputTokens;
              outputTokens = evt.usageMetadata.candidatesTokenCount ?? outputTokens;
              totalTokens = evt.usageMetadata.totalTokenCount ?? totalTokens;
            }
          } catch {
            // ignore partial lines
          }
        }
      });

      response.data.on("end", () => {
        if (signal?.aborted) {
          finishReject(createAbortError(this.providerKey, signal.reason, signal));
          return;
        }
        if (!fullContent && toolCalls.length === 0) {
          finishReject(
            new ProviderError({
              providerKey: this.providerKey,
              code: "empty_stream",
              statusCode: 502,
              recoverable: true,
              publicMessage: "Google Gemini stream ended without text output.",
            })
          );
          return;
        }
        finishResolve({
          content: fullContent,
          toolCalls,
          finishReason: toolCalls.length && finishReason === "STOP" ? "tool_calls" : finishReason,
          usage: {
            inputTokens,
            outputTokens,
            totalTokens,
            tokenSource: inputTokens != null || outputTokens != null ? "provider_reported" : "unavailable",
          },
        });
      });

      response.data.on("close", () => {
        if (!settled && signal?.aborted) {
          finishReject(createAbortError(this.providerKey, signal.reason, signal));
        }
      });

      response.data.on("error", (err) => finishReject(classifyHttpError(this.providerKey, err, signal)));
    });
  }
}

module.exports = GeminiAdapter;
