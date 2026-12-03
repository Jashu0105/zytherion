const crypto = require("crypto");
const path = require("path");

function deriveKeyFromSecret(secret) {
  return crypto.createHash("sha256").update(String(secret)).digest();
}

function getEncryptionKey() {
  const primary = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (primary && String(primary).trim().length >= 16) {
    return deriveKeyFromSecret(primary.trim());
  }
  const fallback = process.env.JWT_SECRET || "zytherion-dev-ephemeral-key";
  return deriveKeyFromSecret(fallback);
}

function getLegacyEncryptionKeys() {
  const keys = [];
  const rawLegacy = [
    process.env.LEGACY_CREDENTIAL_KEY,
    process.env.LEGACY_JWT_SECRET,
    ...(process.env.LEGACY_CREDENTIAL_SECRETS || "").split(","),
  ];
  // If CREDENTIAL_ENCRYPTION_KEY is newly introduced, keys previously encrypted using JWT_SECRET can still be decrypted cleanly
  if (process.env.CREDENTIAL_ENCRYPTION_KEY && process.env.JWT_SECRET) {
    rawLegacy.push(process.env.JWT_SECRET);
  }
  const seen = new Set();
  for (const s of rawLegacy) {
    const trimmed = typeof s === "string" ? s.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(deriveKeyFromSecret(trimmed));
  }
  return keys;
}

const config = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || "development",
  mongoUri: process.env.MONGO_URI || "",
  jwtSecret: process.env.JWT_SECRET || "zytherion-dev-jwt-secret",
  refreshTokenSecret:
    process.env.REFRESH_TOKEN_SECRET || "zytherion-dev-refresh-secret",
  hasDedicatedEncryptionKey: Boolean(
    process.env.CREDENTIAL_ENCRYPTION_KEY &&
      process.env.CREDENTIAL_ENCRYPTION_KEY.trim().length >= 16
  ),
  getEncryptionKey,
  getLegacyEncryptionKeys,
  deriveKeyFromSecret,
  modelCatalogCacheTtlMs:
    Number(process.env.MODEL_CATALOG_CACHE_TTL_MS) || 5 * 60 * 1000,
  frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000",
  adminEmail:
    process.env.ADMIN_EMAIL &&
    !/your_|example|changeme/i.test(process.env.ADMIN_EMAIL)
      ? process.env.ADMIN_EMAIL.toLowerCase().trim()
      : "developer@zytherion.ai",
  hasExplicitAdminEmail: Boolean(
    process.env.ADMIN_EMAIL &&
      !/your_|example|changeme/i.test(process.env.ADMIN_EMAIL) &&
      process.env.ADMIN_EMAIL.trim()
  ),
  adminUserId: process.env.ADMIN_USER_ID ? String(process.env.ADMIN_USER_ID).trim() : "",
  dataDir: path.join(__dirname, "..", "..", "data"),
  uploadsDir: path.join(__dirname, "..", "..", "data", "uploads"),
  providers: {
    openrouter: {
      apiKey: process.env.OPENROUTER_API_KEY || "",
      baseUrl: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    },
    openai: {
      apiKey: process.env.OPENAI_API_KEY || "",
      baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    },
    anthropic: {
      apiKey: process.env.ANTHROPIC_API_KEY || "",
      baseUrl: process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1",
    },
    gemini: {
      apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "",
      baseUrl:
        process.env.GEMINI_BASE_URL ||
        "https://generativelanguage.googleapis.com/v1beta",
    },
    compatible: {
      apiKey: process.env.COMPATIBLE_API_KEY || "",
      baseUrl: process.env.COMPATIBLE_BASE_URL || "",
    },
  },
  search: {
    tavilyApiKey: process.env.TAVILY_API_KEY || "",
    serperApiKey: process.env.SERPER_API_KEY || "",
  },
  resendApiKey: process.env.RESEND_API_KEY || "",
};

const KNOWN_INSECURE_SECRETS = new Set([
  "zytherion-dev-jwt-secret",
  "zytherion-dev-refresh-secret",
  "zytherion-dev-ephemeral-key",
  "changeme",
  "secret",
]);

function isWeakOrDefaultSecret(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed.length < 16) return true;
  const lower = trimmed.toLowerCase();
  if (KNOWN_INSECURE_SECRETS.has(lower)) return true;
  if (/^(your_|example|changeme|placeholder)/i.test(lower)) return true;
  return false;
}

function validateRuntimeSecurityConfig(overrides = null) {
  const effective = overrides ? { ...config, ...overrides } : config;
  const nodeEnv = String(effective.nodeEnv || "development").trim().toLowerCase();
  if (nodeEnv !== "production") {
    return { valid: true, mode: nodeEnv, errors: [] };
  }

  const errors = [];
  if (!String(effective.mongoUri || "").trim()) {
    errors.push("MONGO_URI is required when NODE_ENV=production.");
  }
  if (isWeakOrDefaultSecret(effective.jwtSecret)) {
    errors.push("JWT_SECRET must be a strong non-default secret (>= 16 chars) in production.");
  }
  if (isWeakOrDefaultSecret(effective.refreshTokenSecret)) {
    errors.push("REFRESH_TOKEN_SECRET must be a strong non-default secret (>= 16 chars) in production.");
  }

  const hasExplicitCredOverride =
    overrides && Object.prototype.hasOwnProperty.call(overrides, "credentialEncryptionKey");
  const rawCredKey = hasExplicitCredOverride
    ? overrides.credentialEncryptionKey
    : process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (hasExplicitCredOverride) {
    if (isWeakOrDefaultSecret(rawCredKey)) {
      errors.push("CREDENTIAL_ENCRYPTION_KEY must be set to a strong key (>= 16 chars) in production.");
    }
  } else if (!effective.hasDedicatedEncryptionKey || isWeakOrDefaultSecret(rawCredKey)) {
    errors.push("CREDENTIAL_ENCRYPTION_KEY must be set to a strong key (>= 16 chars) in production.");
  }

  if (errors.length > 0) {
    const err = new Error(`Production security configuration error: ${errors.join(" ")}`);
    err.code = "INVALID_PRODUCTION_CONFIG";
    err.validationErrors = errors;
    throw err;
  }

  return { valid: true, mode: nodeEnv, errors: [] };
}

config.validateRuntimeSecurityConfig = validateRuntimeSecurityConfig;
config.isWeakOrDefaultSecret = isWeakOrDefaultSecret;

module.exports = config;
