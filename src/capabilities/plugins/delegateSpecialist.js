const { DEFAULT_AGENT_SPECS } = require("../../agents/defaultAgents");
const { executeInference } = require("../../providers/inferenceService");
const { isAbortError } = require("../../providers/baseAdapter");

const ALLOWED_SPECIALIST_SLUGS = [
  "zytherion-research",
  "zytherion-code",
  "zytherion-analyst",
  "zytherion-writer",
];

module.exports = {
  id: "delegate_specialist",
  category: "research",
  displayName: "Bounded Specialist Delegation",
  description:
    "Run a single-depth, read-only consultation with a built-in specialist agent (Research, Code, Analyst, or Writer) for focused synthesis.",
  modelExposed: true,
  permissions: {
    agentFlag: "specialistDelegation",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member"],
    platformAdminOnly: false,
    riskLevel: "compute_safe",
  },
  limits: {
    timeoutMs: 12000,
    maxResultChars: 4000,
    maxCallsPerTurn: 1,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["specialistSlug", "task"],
    properties: {
      specialistSlug: {
        type: "string",
        enum: ALLOWED_SPECIALIST_SLUGS,
        description: "Target specialist agent slug",
      },
      task: {
        type: "string",
        minLength: 10,
        maxLength: 1000,
        description: "Focused subtask prompt for the specialist",
      },
    },
  },
  async execute(args, runtimeContext = {}) {
    const depth = Number(runtimeContext.delegationDepth) || 0;
    if (depth >= 1) {
      return {
        ok: false,
        code: "DELEGATION_DEPTH_EXCEEDED",
        summary: "Nested specialist delegation is prohibited.",
        detail: "Nested specialist delegation is prohibited.",
      };
    }

    const spec = DEFAULT_AGENT_SPECS.find((a) => a.slug === args.specialistSlug);
    if (!spec) {
      return {
        ok: false,
        code: "UNKNOWN_SPECIALIST",
        summary: `Specialist '${args.specialistSlug}' not found.`,
        detail: `Specialist '${args.specialistSlug}' not found.`,
      };
    }

    // Strict read-only single-shot specialist config (tools disabled, zero recursion)
    const boundedAgent = {
      ...spec,
      toolPermissions: {
        webSearch: false,
        attachmentReader: false,
        projectContext: false,
        workspaceMetrics: false,
        specialistDelegation: false,
      },
      executionConfig: {
        allowTools: false,
        maxToolSteps: 0,
        showTaskPlan: false,
      },
    };

    try {
      const result = await executeInference({
        organizationId: runtimeContext.organizationId,
        userId: runtimeContext.userId,
        conversationId: runtimeContext.conversationId || null,
        agent: boundedAgent,
        requestedProviderKey: spec.providerKey || null,
        requestedModelId: spec.modelId || null,
        selectionMode: spec.modelSelectionMode || "auto",
        systemPrompt: [
          spec.systemInstructions,
          "You are serving as an internal single-shot specialist helper (depth 1). Provide a concise, direct, strictly accurate synthesis with no tool calls.",
        ].join("\n"),
        messages: [{ role: "user", content: args.task }],
        images: [],
        tools: [],
        temperature: spec.contextSettings?.temperature ?? 0.3,
        maxTokens: 800,
        stream: false,
        fallbackEnabled: true,
        signal: runtimeContext.signal || null,
        isPlatformAdmin: Boolean(runtimeContext.isPlatformAdmin),
      });

      return {
        ok: true,
        summary: `Consulted ${spec.name}`,
        text: `[SPECIALIST_OUTPUT: ${spec.name}]\n${result.content || ""}`,
        data: {
          specialistSlug: spec.slug,
          modelId: result.modelId,
          fallbackUsed: Boolean(result.fallbackUsed),
        },
      };
    } catch (err) {
      if (isAbortError(err, runtimeContext.signal)) {
        throw err;
      }
      return {
        ok: false,
        code: err.code || "SPECIALIST_FAILED",
        summary: err.publicMessage || `Specialist '${spec.name}' failed.`,
        detail: err.publicMessage || err.message || "Specialist execution failed.",
      };
    }
  },
};
