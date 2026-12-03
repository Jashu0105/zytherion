const axios = require("axios");
const {
  BaseProviderAdapter,
  classifyHttpError,
  ProviderError,
  createAbortError,
  attachStreamAbort,
} = require("../baseAdapter");

class AnthropicAdapter extends BaseProviderAdapter {
  constructor() {
    super("anthropic", "Anthropic Claude");
  }

  _headers(apiKey) {
    return {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    };
  }

  _parseJsonObject(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  _buildTools(tools = []) {
    if (!Array.isArray(tools) || tools.length === 0) return [];
    return tools
      .filter((t) => t?.function?.name)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || "",
        input_schema: t.function.parameters || { type: "object", properties: {} },
      }));
  }

  _buildMessages(messages = [], images = []) {
    const out = [];
    const pushMerged = (role, blockOrText) => {
      const prev = out[out.length - 1];
      if (prev && prev.role === role) {
        const prevArr = Array.isArray(prev.content)
          ? prev.content
          : [{ type: "text", text: String(prev.content || "") }];
        const nextArr = Array.isArray(blockOrText)
          ? blockOrText
          : [{ type: "text", text: String(blockOrText || "") }];
        prev.content = [...prevArr, ...nextArr];
      } else {
        out.push({ role, content: blockOrText });
      }
    };

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === "system") continue;

      if (msg.role === "tool") {
        pushMerged("user", [
          {
            type: "tool_result",
            tool_use_id: msg.tool_call_id || `tool_${i}`,
            content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
          },
        ]);
        continue;
      }

      const role = msg.role === "assistant" ? "assistant" : "user";
      if (role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const blocks = [];
        if (msg.content) {
          blocks.push({ type: "text", text: msg.content });
        }
        for (let t = 0; t < msg.tool_calls.length; t++) {
          const tc = msg.tool_calls[t];
          blocks.push({
            type: "tool_use",
            id: tc.id || `toolu_${i}_${t}`,
            name: tc.function?.name || "unknown_tool",
            input: this._parseJsonObject(tc.function?.arguments),
          });
        }
        pushMerged("assistant", blocks);
        continue;
      }

      const isLastUser = i === messages.length - 1 && role === "user";
      if (isLastUser && images.length > 0) {
        const blocks = [{ type: "text", text: msg.content || "" }];
        for (const img of images) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(img.dataUrl || "");
          if (match) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: match[1], data: match[2] },
            });
          }
        }
        pushMerged(role, blocks);
      } else {
        pushMerged(role, msg.content || "");
      }
    }
    return out;
  }

  async checkConnection({ apiKey, baseUrl, signal = null }) {
    const endpoint = `${(baseUrl || "https://api.anthropic.com/v1").replace(/\/+$/, "")}/models`;
    try {
      const res = await axios.get(endpoint, {
        headers: this._headers(apiKey),
        timeout: 8000,
        ...(signal ? { signal } : {}),
      });
      return {
        ok: true,
        status: "connected",
        modelCount: res.data?.data?.length || 0,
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

    const endpoint = `${(credentials.baseUrl || "https://api.anthropic.com/v1").replace(/\/+$/, "")}/messages`;
    const payload = {
      model: request.modelIdentifier,
      system: request.systemPrompt || undefined,
      messages: this._buildMessages(request.messages, request.images),
      max_tokens: request.maxTokens ?? 2048,
      temperature: request.temperature ?? 0.6,
    };
    const mappedTools =
      request.tools?.length && request.useTools !== false ? this._buildTools(request.tools) : [];
    if (mappedTools.length > 0) {
      payload.tools = mappedTools;
    }

    try {
      const res = await axios.post(endpoint, payload, {
        headers: this._headers(credentials.apiKey),
        timeout: request.timeoutMs || 60000,
        ...(signal ? { signal } : {}),
      });
      const blocks = res.data?.content || [];
      const content = blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      const toolCalls = blocks
        .filter((b) => b.type === "tool_use" && b.name)
        .map((b, idx) => ({
          id: b.id || `toolu_${idx}`,
          type: "function",
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input && typeof b.input === "object" ? b.input : {}),
          },
        }));

      if (!content && toolCalls.length === 0) {
        throw new ProviderError({
          providerKey: this.providerKey,
          code: "empty_response",
          statusCode: 502,
          recoverable: true,
          publicMessage: "Anthropic returned an empty completion.",
        });
      }
      const u = res.data?.usage;
      const inputTokens = typeof u?.input_tokens === "number" ? u.input_tokens : null;
      const outputTokens = typeof u?.output_tokens === "number" ? u.output_tokens : null;
      return {
        content,
        toolCalls,
        finishReason: res.data?.stop_reason || (toolCalls.length ? "tool_calls" : "end_turn"),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens:
            inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null,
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

    const endpoint = `${(credentials.baseUrl || "https://api.anthropic.com/v1").replace(/\/+$/, "")}/messages`;
    const payload = {
      model: request.modelIdentifier,
      system: request.systemPrompt || undefined,
      messages: this._buildMessages(request.messages, request.images),
      max_tokens: request.maxTokens ?? 2048,
      temperature: request.temperature ?? 0.6,
      stream: true,
    };
    const mappedTools =
      request.tools?.length && request.useTools !== false ? this._buildTools(request.tools) : [];
    if (mappedTools.length > 0) {
      payload.tools = mappedTools;
    }

    let response;
    try {
      response = await axios.post(endpoint, payload, {
        headers: this._headers(credentials.apiKey),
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
      let finishReason = "end_turn";
      let settled = false;
      let cleanupAbort = () => {};
      const activeToolBlocks = new Map();
      const completedToolCalls = [];

      const finalizeToolBlock = (idx) => {
        const block = activeToolBlocks.get(idx);
        if (!block || block.finalized) return;
        block.finalized = true;
        const argsStr = block.argsJson.trim()
          ? block.argsJson
          : JSON.stringify(block.fallbackInput && typeof block.fallbackInput === "object" ? block.fallbackInput : {});
        completedToolCalls.push({
          id: block.id || `toolu_${idx}`,
          type: "function",
          function: {
            name: block.name,
            arguments: argsStr,
          },
        });
      };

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
            if (evt.type === "message_start" && evt.message?.usage) {
              inputTokens = evt.message.usage.input_tokens ?? inputTokens;
            } else if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") {
              activeToolBlocks.set(evt.index ?? activeToolBlocks.size, {
                id: evt.content_block.id || `toolu_${evt.index ?? activeToolBlocks.size}`,
                name: evt.content_block.name || "unknown_tool",
                argsJson: "",
                fallbackInput: evt.content_block.input || {},
                finalized: false,
              });
            } else if (evt.type === "content_block_delta") {
              if (evt.delta?.type === "text_delta" && evt.delta.text) {
                fullContent += evt.delta.text;
                onChunk?.({ type: "delta", text: evt.delta.text });
              } else if (evt.delta?.type === "input_json_delta" && typeof evt.delta.partial_json === "string") {
                const blk = activeToolBlocks.get(evt.index);
                if (blk) blk.argsJson += evt.delta.partial_json;
              }
            } else if (evt.type === "content_block_stop") {
              finalizeToolBlock(evt.index);
            } else if (evt.type === "message_delta") {
              if (evt.delta?.stop_reason) finishReason = evt.delta.stop_reason;
              if (evt.usage?.output_tokens != null) outputTokens = evt.usage.output_tokens;
            }
          } catch {
            // ignore non-json lines
          }
        }
      });

      response.data.on("end", () => {
        if (signal?.aborted) {
          finishReject(createAbortError(this.providerKey, signal.reason, signal));
          return;
        }
        for (const idx of activeToolBlocks.keys()) {
          finalizeToolBlock(idx);
        }
        if (!fullContent && completedToolCalls.length === 0) {
          finishReject(
            new ProviderError({
              providerKey: this.providerKey,
              code: "empty_stream",
              statusCode: 502,
              recoverable: true,
              publicMessage: "Anthropic stream ended without text output.",
            })
          );
          return;
        }
        finishResolve({
          content: fullContent,
          toolCalls: completedToolCalls,
          finishReason: finishReason === "tool_use" ? "tool_calls" : finishReason,
          usage: {
            inputTokens,
            outputTokens,
            totalTokens:
              inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null,
            tokenSource:
              inputTokens != null || outputTokens != null ? "provider_reported" : "unavailable",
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

module.exports = AnthropicAdapter;
