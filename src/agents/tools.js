const { listPermittedCapabilities } = require("../capabilities/registry");
const { executeCapability } = require("../capabilities/toolPipeline");
const webSearchPlugin = require("../capabilities/plugins/webSearch");
const projectContextPlugin = require("../capabilities/plugins/projectContext");

async function runWebSearch(query, { signal = null } = {}) {
  return webSearchPlugin.execute({ query }, { signal });
}

async function runProjectContextTool(organizationId, projectId, userId = null) {
  const { db } = require("../db/database");
  if (!projectId) return null;
  const project = await db.repo("Project").findOne({
    _id: String(projectId),
    organizationId: String(organizationId),
  });
  if (!project) return null;
  if (
    userId &&
    project.experienceMode === "personal" &&
    project.ownerUserId &&
    String(project.ownerUserId) !== String(userId)
  ) {
    return null;
  }
  return {
    name: project.name,
    description: project.description,
    instructions: project.instructions,
    sharedKnowledgeNotes: project.sharedKnowledgeNotes,
  };
}

async function executePermittedTool({
  toolName,
  args = {},
  agent,
  organizationId,
  userId = null,
  orgSettings = null,
  userRole = "member",
  isPlatformAdmin = false,
  signal = null,
}) {
  return executeCapability(toolName, args, {
    organizationId,
    userId,
    agent,
    orgSettings,
    userRole,
    isPlatformAdmin,
    signal,
  });
}

function getAllowedToolDefinitions(
  agent,
  allowExternalWebSearch = true,
  { orgSettings = null, userRole = "member", isPlatformAdmin = false } = {}
) {
  const effectiveOrgSettings = orgSettings || {
    allowExternalWebSearch: allowExternalWebSearch !== false,
  };
  return listPermittedCapabilities({
    agentConfig: agent,
    orgSettings: effectiveOrgSettings,
    userRole,
    isPlatformAdmin,
  });
}

module.exports = {
  runWebSearch,
  runProjectContextTool,
  executePermittedTool,
  getAllowedToolDefinitions,
  projectContextPlugin,
};
