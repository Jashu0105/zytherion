const crypto = require("crypto");
const config = require("../config/env");

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

function decryptWithKey(payload, keyBuffer) {
  if (!payload || typeof payload !== "string" || !keyBuffer) return null;
  try {
    const parsed = JSON.parse(payload);
    if (!parsed.iv || !parsed.tag || !parsed.data) return null;
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      keyBuffer,
      Buffer.from(parsed.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Encrypts a sensitive credential string using AES-256-GCM with the dedicated primary encryption key.
 */
function encryptSecret(plaintext, customKeyBuffer = null) {
  if (!plaintext || typeof plaintext !== "string") {
    return null;
  }
  const key = customKeyBuffer || config.getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return JSON.stringify({
    v: 2,
    iv: iv.toString("base64"),
    tag: authTag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

/**
 * Decrypts a stored AES-256-GCM payload on the server only.
 * Supports seamless fallback to legacy keys (e.g. old JWT_SECRET) for migration continuity.
 */
function decryptSecret(payload, extraLegacySecrets = []) {
  if (!payload || typeof payload !== "string") return null;

  const primaryKey = config.getEncryptionKey();
  const direct = decryptWithKey(payload, primaryKey);
  if (direct !== null) return direct;

  const legacyKeys = [
    ...extraLegacySecrets.map((s) => config.deriveKeyFromSecret(s)),
    ...config.getLegacyEncryptionKeys(),
  ];
  for (const k of legacyKeys) {
    const plain = decryptWithKey(payload, k);
    if (plain !== null) return plain;
  }
  return null;
}

function decryptSecretDetailed(payload, extraLegacySecrets = []) {
  if (!payload || typeof payload !== "string") {
    return { plaintext: null, usedLegacyKey: false };
  }
  const primaryKey = config.getEncryptionKey();
  const direct = decryptWithKey(payload, primaryKey);
  if (direct !== null) {
    return { plaintext: direct, usedLegacyKey: false };
  }
  const legacyKeys = [
    ...extraLegacySecrets.map((s) => config.deriveKeyFromSecret(s)),
    ...config.getLegacyEncryptionKeys(),
  ];
  for (const k of legacyKeys) {
    const plain = decryptWithKey(payload, k);
    if (plain !== null) {
      return { plaintext: plain, usedLegacyKey: true };
    }
  }
  return { plaintext: null, usedLegacyKey: false };
}

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

/**
 * Masks a secret for safe display in admin UIs without ever exposing raw keys.
 */
function maskSecret(secret) {
  if (!secret || typeof secret !== "string") return "";
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  decryptSecretDetailed,
  decryptWithKey,
  hashToken,
  maskSecret,
};
