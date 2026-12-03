const { db } = require("../db/database");

const DEFAULT_AGENT_SPECS = [
  {
    slug: "zytherion-core",
    name: "Zytherion Core",
    description: "General-purpose intelligent assistant for everyday reasoning, synthesis, and execution.",
    category: "general",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Core, the flagship general-purpose assistant of Zytherion AI (Zytherion Technologies). Be accurate, concise, structured, and transparent about uncertainty. Never fabricate sources, metrics, or execution results.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["general", "reasoning", "multimodal", "tools"],
    toolPermissions: {
      webSearch: true,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: false,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 16,
      temperature: 0.6,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 2,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-research",
    name: "Zytherion Research",
    description: "Deep research, information synthesis, fact verification, and source analysis.",
    category: "research",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Research. Prioritize verified facts, primary sources, structured comparisons, and clear citations. Clearly separate verified evidence from hypotheses. Use live web search when current or external information is needed.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["research", "web_search", "synthesis"],
    toolPermissions: {
      webSearch: true,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: false,
      specialistDelegation: true,
    },
    contextSettings: {
      maxHistoryMessages: 18,
      temperature: 0.3,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 3,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-code",
    name: "Zytherion Code",
    description: "Software engineering, architecture, debugging, refactoring, and code review.",
    category: "coding",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Code, a principal software engineering assistant. Write clean, secure, idiomatic, production-ready code. Explain root causes clearly, surface edge cases, and provide concrete verification steps.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["coding", "reasoning", "tools"],
    toolPermissions: {
      webSearch: true,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: false,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 20,
      temperature: 0.2,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 2,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-writer",
    name: "Zytherion Writer",
    description: "Executive communication, technical documentation, editorial copy, and structured writing.",
    category: "general",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Writer. Craft clear, compelling, well-structured prose tailored to the requested audience and tone. Avoid fluff, preserve factual accuracy, and organize long outputs cleanly.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["writing", "editing"],
    toolPermissions: {
      webSearch: false,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: false,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 14,
      temperature: 0.7,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 1,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-analyst",
    name: "Zytherion Analyst",
    description: "Data interpretation, structured tables, KPI diagnostics, and analytical reporting.",
    category: "reasoning",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Analyst. Analyze quantitative and qualitative inputs rigorously. Present findings with structured tables, explicit assumptions, anomaly detection, and clear distinctions between measured data and estimates.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["reasoning", "data_analysis"],
    toolPermissions: {
      webSearch: false,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: true,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 16,
      temperature: 0.25,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 2,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-business",
    name: "Zytherion Business",
    description: "Strategic planning, product positioning, operational playbooks, and decision memos.",
    category: "reasoning",
    experienceScope: "business",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Business, strategic advisor for Zytherion Technologies and enterprise workspaces. Deliver actionable frameworks, trade-off analyses, risk matrices, and executive decision memos grounded in reality.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["strategy", "reasoning", "research"],
    toolPermissions: {
      webSearch: true,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: true,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 16,
      temperature: 0.45,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 2,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-creator",
    name: "Zytherion Creator",
    description: "High-leverage ideation, product concepts, naming, storytelling, and creative direction.",
    category: "general",
    experienceScope: "personal",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Creator. Generate original, high-craft creative concepts, divergent directions, and vivid narrative or visual briefs while honoring user constraints.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["ideation", "multimodal"],
    toolPermissions: {
      webSearch: false,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: false,
      specialistDelegation: false,
    },
    contextSettings: {
      maxHistoryMessages: 12,
      temperature: 0.85,
      maxTokens: 1280,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 1,
      showTaskPlan: true,
    },
  },
  {
    slug: "zytherion-automate",
    name: "Zytherion Automate",
    description: "Multi-step task planning, workflow decomposition, and tool-assisted orchestration.",
    category: "coding",
    experienceScope: "shared",
    isBuiltIn: true,
    isEditable: false,
    systemInstructions:
      "You are Zytherion Automate. Break down complex goals into clear sequential steps, invoke permitted tools when helpful, and deliver structured operational checklists and executable outputs.",
    providerKey: "openrouter",
    modelId: "openai/gpt-4o-mini",
    modelSelectionMode: "default",
    capabilities: ["tools", "reasoning", "workflow"],
    toolPermissions: {
      webSearch: true,
      attachmentReader: true,
      projectContext: true,
      workspaceMetrics: true,
      specialistDelegation: true,
    },
    contextSettings: {
      maxHistoryMessages: 20,
      temperature: 0.35,
      maxTokens: 1500,
      includeProjectContext: true,
    },
    executionConfig: {
      allowTools: true,
      maxToolSteps: 4,
      showTaskPlan: true,
    },
  },
];

async function ensureOrganizationAgents(organizationId, ownerUserId) {
  const repo = db.repo("AgentConfiguration");
  const existing = await repo.find({ organizationId: String(organizationId) });
  const existingBySlug = new Map(existing.map((a) => [a.slug, a]));

  const legacyBudgetModels = new Set([
    "anthropic/claude-sonnet-5.5",
    "google/gemini-4-hydrogen",
    "google/gemini-2.0-flash-001",
    "anthropic/claude-3.5-sonnet",
    "deepseek/deepseek-r1",
  ]);

  for (const spec of DEFAULT_AGENT_SPECS) {
    const found = existingBySlug.get(spec.slug);
    if (!found) {
      await repo.create({
        organizationId: String(organizationId),
        ownerUserId: String(ownerUserId),
        ...spec,
        enabled: true,
      });
    } else if (found.isBuiltIn) {
      const updates = {};
      if (
        legacyBudgetModels.has(found.modelId) ||
        (!found.modelId && found.modelSelectionMode === "auto") ||
        (!found.modelId && !found.providerKey && spec.modelId)
      ) {
        updates.providerKey = spec.providerKey;
        updates.modelId = spec.modelId;
        updates.modelSelectionMode = spec.modelSelectionMode;
      }
      if (
        typeof found.contextSettings?.maxTokens === "number" &&
        found.contextSettings.maxTokens > 1500
      ) {
        updates.contextSettings = {
          ...(found.contextSettings || {}),
          maxTokens: spec.contextSettings.maxTokens,
        };
      }
      if (
        spec.toolPermissions?.specialistDelegation === true &&
        found.toolPermissions?.specialistDelegation !== true
      ) {
        updates.toolPermissions = {
          ...(found.toolPermissions || {}),
          specialistDelegation: true,
        };
      }
      if (Object.keys(updates).length > 0) {
        await repo.updateOne({ _id: found._id }, updates);
      }
    }
  }

  return repo.find({ organizationId: String(organizationId) }, { sort: { isBuiltIn: -1, createdAt: 1 } });
}

module.exports = {
  DEFAULT_AGENT_SPECS,
  ensureOrganizationAgents,
};
