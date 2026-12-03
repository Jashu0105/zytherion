module.exports = {
  id: "workspace_metrics",
  category: "data_analysis",
  displayName: "Workspace Metrics",
  description: "Retrieve actual measured usage and request summary for the active organization.",
  modelExposed: true,
  permissions: {
    agentFlag: "workspaceMetrics",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member"],
    platformAdminOnly: false,
    riskLevel: "read_internal",
  },
  limits: {
    timeoutMs: 8000,
    maxResultChars: 6000,
    maxCallsPerTurn: 2,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      days: {
        type: "number",
        minimum: 1,
        maximum: 365,
        description: "Lookback window in days (default 30)",
      },
    },
  },
  async execute(args, runtimeContext) {
    const getMetrics = runtimeContext?.services?.getScopedUsageSummary;
    if (typeof getMetrics !== "function") {
      return {
        ok: false,
        summary: "Usage metrics service unavailable.",
        detail: "Usage metrics service unavailable.",
      };
    }

    const days = args.days !== undefined ? Number(args.days) : 30;
    const summary = await getMetrics({ days });
    return {
      ok: true,
      summary: `Retrieved usage metrics (${summary.totals.requests} requests in last ${summary.windowDays}d).`,
      text: JSON.stringify(summary.totals),
    };
  },
};
