"use strict";

const { queryPublicApis } = require("../../services/publicApisService");

module.exports = {
  id: "public_apis_lookup",
  category: "developer_tools",
  displayName: "Public APIs Catalog",
  description:
    "Search the curated github.com/public-apis/public-apis directory of free public APIs by keyword, category, auth requirement, HTTPS support, and CORS support.",
  modelExposed: true,
  permissions: {
    agentFlag: "projectContext",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member"],
    platformAdminOnly: false,
    riskLevel: "read_internal",
  },
  limits: {
    timeoutMs: 3000,
    maxResultChars: 8000,
    maxCallsPerTurn: 3,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      query: {
        type: "string",
        maxLength: 120,
        description: "Keyword to search API names, descriptions, and categories",
      },
      category: {
        type: "string",
        maxLength: 80,
        description: "Optional exact category filter (e.g., Weather, Finance, Development, Geocoding)",
      },
      auth: {
        type: "string",
        enum: ["all", "none", "required", "apiKey", "OAuth"],
        description: "Authentication requirement filter",
      },
      httpsOnly: {
        type: "boolean",
        description: "Require HTTPS support",
      },
      cors: {
        type: "string",
        enum: ["all", "yes", "no"],
        description: "CORS support filter",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 25,
        description: "Maximum number of matching APIs to return (default 8)",
      },
    },
  },
  async execute(args = {}) {
    const safeLimit = Math.min(Math.max(Number(args.limit) || 8, 1), 25);
    const result = queryPublicApis({
      query: args.query || "",
      category: args.category || "",
      auth: args.auth || "all",
      httpsOnly: Boolean(args.httpsOnly),
      cors: args.cors || "all",
      limit: safeLimit,
    });

    if (!result.entries.length) {
      return {
        ok: true,
        summary: "No matching public APIs found in catalog.",
        text: `Searched ${result.totalEntries} APIs from ${result.source} across ${result.totalCategories} categories; 0 entries matched the filters.`,
      };
    }

    const lines = result.entries.map(
      (item, idx) =>
        `${idx + 1}. ${item.name} [${item.category}] — ${item.description} | Auth: ${item.auth} | HTTPS: ${
          item.https ? "Yes" : "No"
        } | CORS: ${item.cors} | URL: ${item.url}`
    );

    return {
      ok: true,
      summary: `Found ${result.filteredCount} matching API(s) in public-apis (showing ${result.entries.length}).`,
      text: `Source: ${result.source}\nShowing ${result.entries.length} of ${result.filteredCount} matching public APIs:\n${lines.join("\n")}`,
    };
  },
};
