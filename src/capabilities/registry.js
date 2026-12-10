const CAPABILITY_ID_RE = /^[a-z][a-z0-9_]*$/;

const capabilities = new Map();

function assertValidSchemaShape(schema, id) {
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    throw new Error(`Capability '${id}' must define an object inputSchema.`);
  }
  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    throw new Error(`Capability '${id}' inputSchema.required must be an array.`);
  }
  if (schema.properties !== undefined && (typeof schema.properties !== "object" || Array.isArray(schema.properties))) {
    throw new Error(`Capability '${id}' inputSchema.properties must be an object.`);
  }
}

function validateCapabilityContract(plugin) {
  if (!plugin || typeof plugin !== "object") {
    throw new Error("Capability plugin must be an object.");
  }
  if (typeof plugin.id !== "string" || !CAPABILITY_ID_RE.test(plugin.id)) {
    throw new Error(`Invalid capability id '${plugin.id}'; expected snake_case identifier.`);
  }
  if (typeof plugin.category !== "string" || !plugin.category.trim()) {
    throw new Error(`Capability '${plugin.id}' missing category.`);
  }
  if (typeof plugin.displayName !== "string" || !plugin.displayName.trim()) {
    throw new Error(`Capability '${plugin.id}' missing displayName.`);
  }
  if (typeof plugin.description !== "string" || !plugin.description.trim()) {
    throw new Error(`Capability '${plugin.id}' missing description.`);
  }
  if (!plugin.permissions || typeof plugin.permissions !== "object") {
    throw new Error(`Capability '${plugin.id}' missing permissions metadata.`);
  }
  if (!plugin.limits || typeof plugin.limits !== "object") {
    throw new Error(`Capability '${plugin.id}' missing limits metadata.`);
  }
  const { timeoutMs, maxResultChars, maxCallsPerTurn } = plugin.limits;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 12000) {
    throw new Error(`Capability '${plugin.id}' limits.timeoutMs must be within 1..12000.`);
  }
  if (!Number.isFinite(maxResultChars) || maxResultChars <= 0) {
    throw new Error(`Capability '${plugin.id}' limits.maxResultChars must be positive.`);
  }
  if (!Number.isFinite(maxCallsPerTurn) || maxCallsPerTurn <= 0) {
    throw new Error(`Capability '${plugin.id}' limits.maxCallsPerTurn must be positive.`);
  }
  assertValidSchemaShape(plugin.inputSchema, plugin.id);
  if (typeof plugin.execute !== "function") {
    throw new Error(`Capability '${plugin.id}' must define an async execute() function.`);
  }
}

function registerCapability(plugin, { allowReplace = false } = {}) {
  validateCapabilityContract(plugin);
  if (capabilities.has(plugin.id) && !allowReplace) {
    throw new Error(`Capability '${plugin.id}' is already registered.`);
  }
  capabilities.set(plugin.id, plugin);
  return plugin;
}

function getCapability(id) {
  if (!id || typeof id !== "string") return null;
  return capabilities.get(id) || null;
}

function listRegisteredCapabilities() {
  return Array.from(capabilities.values());
}

/**
 * Evaluates monotonic organization policies, role RBAC, platform admin constraints,
 * and agent-level tool permission flags.
 */
function checkCapabilityPermission(
  plugin,
  {
    agentConfig = null,
    orgSettings = null,
    userRole = "member",
    isPlatformAdmin = false,
  } = {}
) {
  const perms = plugin?.permissions || {};

  if (perms.platformAdminOnly && !isPlatformAdmin) {
    return {
      allowed: false,
      code: "BLOCKED_PLATFORM_ADMIN",
      blockedBy: "platform_admin",
      reason: `${plugin.id} requires platform administrator privileges.`,
    };
  }

  if (Array.isArray(perms.allowedOrgRoles) && perms.allowedOrgRoles.length > 0) {
    if (!perms.allowedOrgRoles.includes(userRole || "member")) {
      return {
        allowed: false,
        code: "BLOCKED_ORG_ROLE",
        blockedBy: "org_role",
        reason: `${plugin.id} is not permitted for organization role '${userRole}'.`,
      };
    }
  }

  // Monotonic organization policy: cannot be overridden by agent configuration or prompt
  if (perms.orgPolicyFlag && orgSettings && orgSettings[perms.orgPolicyFlag] === false) {
    return {
      allowed: false,
      code: "BLOCKED_ORG_POLICY",
      blockedBy: "org_policy",
      reason: `${plugin.id} blocked by organization policy (${perms.orgPolicyFlag} is disabled).`,
    };
  }

  if (perms.agentFlag) {
    const agentPerms = agentConfig?.toolPermissions || {};
    if (!agentPerms[perms.agentFlag]) {
      return {
        allowed: false,
        code: "BLOCKED_AGENT_PERMISSION",
        blockedBy: "agent_permission",
        reason: `${plugin.id} permission disabled for this agent.`,
      };
    }
  }

  return { allowed: true };
}

function toModelJsonSchema(inputSchema = {}) {
  const cleanProps = {};
  for (const [key, def] of Object.entries(inputSchema.properties || {})) {
    const prop = { type: def.type };
    if (def.description) prop.description = def.description;
    if (Array.isArray(def.enum)) prop.enum = def.enum;
    cleanProps[key] = prop;
  }
  const out = {
    type: "object",
    properties: cleanProps,
  };
  if (Array.isArray(inputSchema.required) && inputSchema.required.length > 0) {
    out.required = [...inputSchema.required];
  }
  return out;
}

function listPermittedCapabilities({
  agentConfig = null,
  orgSettings = null,
  userRole = "member",
  isPlatformAdmin = false,
  includeInternal = false,
} = {}) {
  if (agentConfig && agentConfig.executionConfig?.allowTools === false) {
    return [];
  }

  const permitted = [];
  for (const plugin of capabilities.values()) {
    if (!includeInternal && plugin.modelExposed === false) continue;
    const perm = checkCapabilityPermission(plugin, {
      agentConfig,
      orgSettings,
      userRole,
      isPlatformAdmin,
    });
    if (!perm.allowed) continue;

    permitted.push({
      type: "function",
      function: {
        name: plugin.id,
        description: plugin.description,
        parameters: toModelJsonSchema(plugin.inputSchema),
      },
    });
  }
  return permitted;
}

// Register vetted built-in capabilities once at startup
const BUILTIN_PLUGINS = [
  require("./plugins/webSearch"),
  require("./plugins/attachmentReader"),
  require("./plugins/projectContext"),
  require("./plugins/workspaceMetrics"),
  require("./plugins/delegateSpecialist"),
  require("./plugins/publicApisCatalog"),
];

for (const plugin of BUILTIN_PLUGINS) {
  registerCapability(plugin);
}

function unregisterCapability(id) {
  if (!id) return false;
  return capabilities.delete(String(id));
}

module.exports = {
  registerCapability,
  unregisterCapability,
  getCapability,
  listRegisteredCapabilities,
  checkCapabilityPermission,
  listPermittedCapabilities,
  validateCapabilityContract,
};
