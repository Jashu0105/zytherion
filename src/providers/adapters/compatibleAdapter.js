const axios = require("axios");
const { BaseProviderAdapter, classifyHttpError } = require("../baseAdapter");
const {
  openAICompatibleGenerate,
  openAICompatibleStream,
} = require("./openAICompatibleHelper");

class CompatibleAdapter extends BaseProviderAdapter {
  constructor() {
    super("compatible", "Open-Source / OpenAI-Compatible Endpoint");
  }

  validateConfig({ apiKey, baseUrl }) {
    if (!baseUrl || typeof baseUrl !== "string" || !/^https?:\/\//i.test(baseUrl.trim())) {
      return { valid: false, reason: "Valid Base URL (http:// or https://) is required" };
    }
    // Local open-source endpoints like Ollama/vLLM may not require an API key, though one is recommended for remote endpoints
    return { valid: true };
  }

  async checkConnection({ apiKey, baseUrl, signal = null }) {
    const cleanBase = (baseUrl || "").replace(/\/+$/, "");
    if (!cleanBase) {
      return { ok: false, status: "missing_credentials", error: "Base URL not configured" };
    }
    try {
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const res = await axios.get(`${cleanBase}/models`, {
        headers,
        timeout: 6000,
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
    const headers = credentials.apiKey ? { Authorization: `Bearer ${credentials.apiKey}` } : {};
    return openAICompatibleGenerate({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl,
      headers,
      request: { ...request, signal: request?.signal || credentials?.signal || null },
    });
  }

  async stream(credentials, request, onChunk) {
    const headers = credentials.apiKey ? { Authorization: `Bearer ${credentials.apiKey}` } : {};
    return openAICompatibleStream({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl,
      headers,
      request: { ...request, signal: request?.signal || credentials?.signal || null },
      onChunk,
    });
  }
}

module.exports = CompatibleAdapter;
