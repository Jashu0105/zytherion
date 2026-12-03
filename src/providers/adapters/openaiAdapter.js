const axios = require("axios");
const { BaseProviderAdapter, classifyHttpError } = require("../baseAdapter");
const {
  openAICompatibleGenerate,
  openAICompatibleStream,
} = require("./openAICompatibleHelper");

class OpenAIAdapter extends BaseProviderAdapter {
  constructor() {
    super("openai", "OpenAI");
  }

  async checkConnection({ apiKey, baseUrl, signal = null }) {
    const endpoint = `${(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/models`;
    try {
      const res = await axios.get(endpoint, {
        headers: { Authorization: `Bearer ${apiKey}` },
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
    return openAICompatibleGenerate({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl || "https://api.openai.com/v1",
      headers: { Authorization: `Bearer ${credentials.apiKey}` },
      request: { ...request, signal: request?.signal || credentials?.signal || null },
    });
  }

  async stream(credentials, request, onChunk) {
    return openAICompatibleStream({
      providerKey: this.providerKey,
      baseUrl: credentials.baseUrl || "https://api.openai.com/v1",
      headers: { Authorization: `Bearer ${credentials.apiKey}` },
      request: { ...request, signal: request?.signal || credentials?.signal || null },
      onChunk,
    });
  }
}

module.exports = OpenAIAdapter;
