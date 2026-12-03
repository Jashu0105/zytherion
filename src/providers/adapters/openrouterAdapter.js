const axios = require("axios");
const { BaseProviderAdapter, classifyHttpError } = require("../baseAdapter");
const {
  openAICompatibleGenerate,
  openAICompatibleStream,
} = require("./openAICompatibleHelper");

class OpenRouterAdapter extends BaseProviderAdapter {
  constructor() {
    super("openrouter", "OpenRouter Multi-Model Gateway");
  }

  _headers(apiKey) {
    return {
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://zytherion.ai",
      "X-Title": "Zytherion AI",
    };
  }

  async checkConnection({ apiKey, baseUrl, signal = null }) {
    const endpoint = `${(baseUrl || "https://openrouter.ai/api/v1").replace(/\/+$/, "")}/models`;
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

  async listRemoteModels({ apiKey, baseUrl, signal = null }) {
    const endpoint = `${(baseUrl || "https://openrouter.ai/api/v1").replace(/\/+$/, "")}/models`;
    const res = await axios.get(endpoint, {
      headers: this._headers(apiKey),
      timeout: 10000,
      ...(signal ? { signal } : {}),
    });
    return res.data?.data || [];
  }

  async generate(credentials, request) {
    return openAICompatibleGenerate({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl || "https://openrouter.ai/api/v1",
      headers: this._headers(credentials.apiKey),
      request: { ...request, signal: request?.signal || credentials?.signal || null },
    });
  }

  async stream(credentials, request, onChunk) {
    return openAICompatibleStream({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl || "https://openrouter.ai/api/v1",
      headers: this._headers(credentials.apiKey),
      request: { ...request, signal: request?.signal || credentials?.signal || null },
      onChunk,
    });
  }
}

module.exports = OpenRouterAdapter;
