module.exports = {
  id: "project_context",
  category: "memory_retrieval",
  displayName: "Project Context",
  description: "Retrieve project instructions and shared notes scoped to the active organization and user.",
  modelExposed: false,
  permissions: {
    agentFlag: "projectContext",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member", "viewer"],
    platformAdminOnly: false,
    riskLevel: "read_internal",
  },
  limits: {
    timeoutMs: 5000,
    maxResultChars: 8000,
    maxCallsPerTurn: 2,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      projectId: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        description: "Scoped workspace project ID",
      },
    },
  },
  async execute(args, runtimeContext) {
    const projectId = args.projectId || runtimeContext?.projectId;
    if (!projectId) {
      return {
        ok: false,
        summary: "No projectId supplied.",
        detail: "No projectId supplied.",
      };
    }

    const findProject = runtimeContext?.services?.findScopedProject;
    if (typeof findProject !== "function") {
      return {
        ok: false,
        summary: "Scoped project service unavailable.",
        detail: "Scoped project service unavailable.",
      };
    }

    const project = await findProject(String(projectId));
    if (!project) {
      return {
        ok: false,
        summary: "Project not found in active workspace.",
        detail: "Project not found in active workspace.",
      };
    }

    return {
      ok: true,
      summary: `Loaded project '${project.name}'`,
      text: [
        `[ACTIVE PROJECT CONTEXT: ${project.name}]`,
        `Description: ${project.description || "N/A"}`,
        `Instructions: ${project.instructions || "None"}`,
        `Shared Notes: ${project.sharedKnowledgeNotes || "None"}`,
      ].join("\n"),
      data: {
        name: project.name,
        description: project.description,
        instructions: project.instructions,
        sharedKnowledgeNotes: project.sharedKnowledgeNotes,
      },
    };
  },
};
