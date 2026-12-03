const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    name: { type: String, default: "" },
    password: { type: String, required: true },
    verified: { type: Boolean, default: false },
    verificationToken: { type: String, default: null },
    verificationTokenExpiry: { type: Date, default: null },
    refreshToken: { type: String, default: null },
    resetToken: { type: String, default: null },
    resetTokenExpiry: { type: Date, default: null },
    defaultOrganizationId: { type: String, default: null, index: true },
    lastLogin: { type: Date, default: null },
  },
  { timestamps: true }
);

const organizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true, index: true },
    tagline: { type: String, default: "Intelligence. Without Limits." },
    type: {
      type: String,
      enum: ["personal_developer", "business", "enterprise"],
      default: "personal_developer",
    },
    ownerUserId: { type: String, required: true, index: true },
    branding: {
      primaryColor: { type: String, default: "#3478F6" },
      secondaryColor: { type: String, default: "#37D5F2" },
      backgroundColor: { type: String, default: "#080D19" },
      surfaceColor: { type: String, default: "#101A2C" },
      textColor: { type: String, default: "#F5F7FC" },
    },
    plan: { type: String, default: "developer_founder" },
    status: { type: String, default: "active" },
  },
  { timestamps: true }
);

const organizationMembershipSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    role: {
      type: String,
      enum: ["owner", "admin", "member", "viewer"],
      default: "member",
    },
    permissions: [{ type: String }],
    status: {
      type: String,
      enum: ["active", "invited", "suspended"],
      default: "active",
    },
    invitedBy: { type: String, default: null },
    joinedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
organizationMembershipSchema.index({ organizationId: 1, userId: 1 }, { unique: true });

const organizationSettingsSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, unique: true, index: true },
    defaultExperienceMode: { type: String, enum: ["personal", "business"], default: "personal" },
    defaultProviderKey: { type: String, default: "openrouter" },
    defaultModelId: { type: String, default: "openai/gpt-4o-mini" },
    fallbackEnabled: { type: Boolean, default: true },
    fallbackChain: [
      {
        providerKey: String,
        modelId: String,
      },
    ],
    allowCustomAgents: { type: Boolean, default: true },
    allowExternalWebSearch: { type: Boolean, default: true },
    retentionDays: { type: Number, default: 90 },
    collaborationEnabled: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const aiProviderSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    providerKey: { type: String, required: true, index: true },
    displayName: { type: String, required: true },
    description: { type: String, default: "" },
    adapterType: { type: String, required: true },
    baseUrl: { type: String, default: "" },
    encryptedApiKey: { type: String, default: null },
    enabled: { type: Boolean, default: true },
    status: {
      type: String,
      enum: ["connected", "configured", "missing_credentials", "error", "disabled"],
      default: "missing_credentials",
    },
    lastCheckedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    supports: {
      streaming: { type: Boolean, default: true },
      tools: { type: Boolean, default: false },
      vision: { type: Boolean, default: false },
      reasoning: { type: Boolean, default: false },
      customEndpoint: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);
aiProviderSchema.index({ organizationId: 1, providerKey: 1 }, { unique: true });

const aiModelSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    providerKey: { type: String, required: true, index: true },
    modelIdentifier: { type: String, required: true },
    displayName: { type: String, required: true },
    description: { type: String, default: "" },
    categories: [{ type: String }],
    capabilities: {
      streaming: { type: Boolean, default: true },
      tools: { type: Boolean, default: false },
      vision: { type: Boolean, default: false },
      reasoning: { type: Boolean, default: false },
      jsonMode: { type: Boolean, default: false },
    },
    contextWindow: { type: Number, default: null },
    maxOutputTokens: { type: Number, default: null },
    pricing: {
      inputPer1M: { type: Number, default: null },
      outputPer1M: { type: Number, default: null },
      source: { type: String, default: "unknown" },
    },
    availabilityStatus: {
      type: String,
      enum: ["available", "unverified", "unavailable", "disabled"],
      default: "unverified",
    },
    availabilityNote: { type: String, default: "" },
    isDefault: { type: Boolean, default: false },
    enabled: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 100 },
  },
  { timestamps: true }
);
aiModelSchema.index({ organizationId: 1, providerKey: 1, modelIdentifier: 1 }, { unique: true });

const agentConfigurationSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    ownerUserId: { type: String, required: true, index: true },
    slug: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: "" },
    category: { type: String, default: "general" },
    experienceScope: { type: String, enum: ["personal", "business", "shared"], default: "shared" },
    isBuiltIn: { type: Boolean, default: false },
    isEditable: { type: Boolean, default: true },
    systemInstructions: { type: String, required: true },
    providerKey: { type: String, default: null },
    modelId: { type: String, default: null },
    modelSelectionMode: {
      type: String,
      enum: ["specific", "default", "auto"],
      default: "default",
    },
    capabilities: [{ type: String }],
    toolPermissions: {
      webSearch: { type: Boolean, default: false },
      attachmentReader: { type: Boolean, default: true },
      projectContext: { type: Boolean, default: true },
      workspaceMetrics: { type: Boolean, default: false },
      specialistDelegation: { type: Boolean, default: false },
    },
    contextSettings: {
      maxHistoryMessages: { type: Number, default: 16 },
      temperature: { type: Number, default: 0.6 },
      maxTokens: { type: Number, default: 2048 },
      includeProjectContext: { type: Boolean, default: true },
    },
    executionConfig: {
      allowTools: { type: Boolean, default: true },
      maxToolSteps: { type: Number, default: 3 },
      showTaskPlan: { type: Boolean, default: true },
    },
    enabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);
agentConfigurationSchema.index({ organizationId: 1, slug: 1 }, { unique: true });

const projectSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    ownerUserId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    description: { type: String, default: "" },
    experienceMode: { type: String, enum: ["personal", "business"], default: "personal" },
    color: { type: String, default: "#3478F6" },
    instructions: { type: String, default: "" },
    sharedKnowledgeNotes: { type: String, default: "" },
    archived: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const conversationSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    projectId: { type: String, default: null, index: true },
    title: { type: String, default: "New Conversation" },
    experienceMode: { type: String, enum: ["personal", "business"], default: "personal" },
    selectedProviderKey: { type: String, default: null },
    selectedModelId: { type: String, default: null },
    modelSelectionMode: { type: String, enum: ["specific", "default", "auto"], default: "default" },
    selectedAgentId: { type: String, default: null },
    contextSettings: {
      maxHistoryMessages: { type: Number, default: 16 },
      temperature: { type: Number, default: 0.6 },
      includeWebSearch: { type: Boolean, default: true },
      fallbackEnabled: { type: Boolean, default: true },
    },
    pinned: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    messageCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: Date.now, index: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

const messageSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    conversationId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    role: { type: String, enum: ["user", "assistant", "system"], required: true },
    content: { type: String, required: true },
    providerKey: { type: String, default: null },
    modelId: { type: String, default: null },
    requestedModelId: { type: String, default: null },
    fallbackUsed: { type: Boolean, default: false },
    fallbackReason: { type: String, default: null },
    agentId: { type: String, default: null },
    agentName: { type: String, default: null },
    executionSummary: { type: mongoose.Schema.Types.Mixed, default: null },
    attachments: [{ type: mongoose.Schema.Types.Mixed }],
    usage: {
      inputTokens: { type: Number, default: null },
      outputTokens: { type: Number, default: null },
      totalTokens: { type: Number, default: null },
      tokenSource: { type: String, default: "unavailable" },
      estimatedCostUsd: { type: Number, default: null },
      latencyMs: { type: Number, default: null },
    },
    editedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const fileAttachmentSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    conversationId: { type: String, default: null, index: true },
    projectId: { type: String, default: null, index: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    kind: { type: String, enum: ["text", "code", "data", "image", "document"], default: "text" },
    extractedText: { type: String, default: "" },
    imageDataUrl: { type: String, default: null },
    storagePath: { type: String, default: null },
  },
  { timestamps: true }
);

const usageRecordSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    conversationId: { type: String, default: null, index: true },
    messageId: { type: String, default: null },
    agentId: { type: String, default: null },
    providerKey: { type: String, required: true, index: true },
    modelId: { type: String, required: true, index: true },
    requestedModelId: { type: String, default: null },
    fallbackUsed: { type: Boolean, default: false },
    inputTokens: { type: Number, default: null },
    outputTokens: { type: Number, default: null },
    totalTokens: { type: Number, default: null },
    tokenSource: { type: String, enum: ["provider_reported", "unavailable"], default: "unavailable" },
    estimatedCostUsd: { type: Number, default: null },
    costType: { type: String, enum: ["estimated", "unavailable"], default: "unavailable" },
    latencyMs: { type: Number, default: 0 },
    status: { type: String, enum: ["success", "fallback_success", "error"], default: "success" },
    errorCode: { type: String, default: null },
  },
  { timestamps: true }
);

const userPreferencesSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    organizationId: { type: String, required: true, index: true },
    experienceMode: { type: String, enum: ["personal", "business"], default: "personal" },
    defaultProviderKey: { type: String, default: null },
    defaultModelId: { type: String, default: null },
    autoModelSelection: { type: Boolean, default: false },
    fallbackEnabled: { type: Boolean, default: true },
    theme: { type: String, enum: ["dark", "light"], default: "dark" },
    language: { type: String, enum: ["en", "es", "fr", "de", "hi"], default: "en" },
    notifications: { type: Boolean, default: true },
    autoDeleteChat: { type: Boolean, default: false },
    autoDeleteAfterDays: { type: Number, default: 30, min: 7, max: 365 },
    enableExport: { type: Boolean, default: true },
    allowCrossConversationMemory: { type: Boolean, default: false },
    savedPrompts: [
      {
        id: String,
        title: String,
        content: String,
        category: String,
        experienceMode: { type: String, default: "personal" },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

const auditLogSchema = new mongoose.Schema(
  {
    organizationId: { type: String, required: true, index: true },
    actorUserId: { type: String, default: null },
    actorEmail: { type: String, default: "system" },
    action: { type: String, required: true, index: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String, default: null },
    summary: { type: String, required: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    ipAddress: { type: String, default: null },
  },
  { timestamps: true }
);

function getMongooseModels() {
  return {
    User: mongoose.models.User || mongoose.model("User", userSchema),
    Organization: mongoose.models.Organization || mongoose.model("Organization", organizationSchema),
    OrganizationMembership:
      mongoose.models.OrganizationMembership ||
      mongoose.model("OrganizationMembership", organizationMembershipSchema),
    OrganizationSettings:
      mongoose.models.OrganizationSettings ||
      mongoose.model("OrganizationSettings", organizationSettingsSchema),
    AIProvider: mongoose.models.AIProvider || mongoose.model("AIProvider", aiProviderSchema),
    AIModel: mongoose.models.AIModel || mongoose.model("AIModel", aiModelSchema),
    AgentConfiguration:
      mongoose.models.AgentConfiguration ||
      mongoose.model("AgentConfiguration", agentConfigurationSchema),
    Project: mongoose.models.Project || mongoose.model("Project", projectSchema),
    Conversation:
      mongoose.models.Conversation || mongoose.model("Conversation", conversationSchema),
    Message: mongoose.models.Message || mongoose.model("Message", messageSchema),
    FileAttachment:
      mongoose.models.FileAttachment || mongoose.model("FileAttachment", fileAttachmentSchema),
    UsageRecord: mongoose.models.UsageRecord || mongoose.model("UsageRecord", usageRecordSchema),
    UserPreferences:
      mongoose.models.UserPreferences ||
      mongoose.model("UserPreferences", userPreferencesSchema),
    AuditLog: mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema),
  };
}

module.exports = {
  getMongooseModels,
};
