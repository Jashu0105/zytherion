const axios = require("axios");
const config = require("../../config/env");
const { isAbortError } = require("../../providers/baseAdapter");

async function runLiveWebSearch(query, { signal = null } = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error("Web search cancelled"), {
      code: "ERR_CANCELED",
      name: "AbortError",
    });
  }

  if (config.search.tavilyApiKey) {
    try {
      const tavilyRes = await axios.post(
        "https://api.tavily.com/search",
        {
          api_key: config.search.tavilyApiKey,
          query,
          search_depth: "basic",
          max_results: 4,
        },
        { timeout: 10000, ...(signal ? { signal } : {}) }
      );
      const results = tavilyRes.data?.results || [];
      if (results.length > 0) {
        return {
          ok: true,
          engine: "tavily",
          summary: `Found ${results.length} live source(s) via Tavily.`,
          text: results
            .map((r) => `Title: ${r.title}\nSource: ${r.url}\nContent: ${r.content}`)
            .join("\n\n"),
        };
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      console.warn("Tavily search failed, checking Serper fallback:", err.message);
    }
  }

  if (config.search.serperApiKey) {
    try {
      const serperRes = await axios.post(
        "https://google.serper.dev/search",
        { q: query },
        {
          headers: {
            "X-API-KEY": config.search.serperApiKey,
            "Content-Type": "application/json",
          },
          timeout: 10000,
          ...(signal ? { signal } : {}),
        }
      );
      const results = (serperRes.data?.organic || []).slice(0, 4);
      if (results.length > 0) {
        return {
          ok: true,
          engine: "serper",
          summary: `Found ${results.length} live source(s) via Serper.`,
          text: results
            .map((r) => `Title: ${r.title}\nSource: ${r.link}\nSnippet: ${r.snippet}`)
            .join("\n\n"),
        };
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      console.warn("Serper search failed:", err.message);
    }
  }

  return {
    ok: false,
    engine: "none",
    summary: "No live web search engine returned results.",
    text: "Web search unavailable or returned no results.",
  };
}

module.exports = {
  id: "web_search",
  category: "web_search",
  displayName: "Live Web Search",
  description: "Search the live web for recent news, documentation, prices, or current facts.",
  modelExposed: true,
  permissions: {
    agentFlag: "webSearch",
    orgPolicyFlag: "allowExternalWebSearch",
    allowedOrgRoles: ["owner", "admin", "member"],
    platformAdminOnly: false,
    riskLevel: "read_external",
  },
  limits: {
    timeoutMs: 10000,
    maxResultChars: 10000,
    maxCallsPerTurn: 3,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: {
        type: "string",
        minLength: 1,
        maxLength: 500,
        description: "Focused search query",
      },
    },
  },
  async execute(args, runtimeContext) {
    return runLiveWebSearch(args.query, { signal: runtimeContext?.signal || null });
  },
};
