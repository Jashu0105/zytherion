const { db } = require("../db/database");
const {
  encryptSecret,
  decryptSecretDetailed,
  decryptWithKey,
} = require("../security/crypto");
const config = require("../config/env");
const { recordAuditLog } = require("../security/auth");

/**
 * Safely re-encrypts any provider credentials encrypted with legacy keys (such as old JWT_SECRET)
 * using the dedicated CREDENTIAL_ENCRYPTION_KEY, verifying decryption before overwriting.
 */
async function migrateEncryptedProviderCredentials(extraLegacySecrets = []) {
  const repo = db.repo("AIProvider");
  const providers = await repo.find({});
  const report = {
    scanned: providers.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
  };

  const primaryKey = config.getEncryptionKey();

  for (const p of providers) {
    if (!p.encryptedApiKey) {
      report.skipped += 1;
      continue;
    }

    const { plaintext, usedLegacyKey } = decryptSecretDetailed(
      p.encryptedApiKey,
      extraLegacySecrets
    );

    if (plaintext === null) {
      report.failed += 1;
      continue;
    }

    if (!usedLegacyKey) {
      report.skipped += 1;
      continue;
    }

    const reEncrypted = encryptSecret(plaintext, primaryKey);
    const verified = decryptWithKey(reEncrypted, primaryKey);
    if (verified !== plaintext) {
      report.failed += 1;
      continue;
    }

    await repo.updateOne({ _id: p._id }, { encryptedApiKey: reEncrypted });
    await recordAuditLog({
      organizationId: p.organizationId,
      actorEmail: "system",
      action: "provider.credential_reencrypted",
      resourceType: "ai_provider",
      resourceId: p.providerKey,
      summary: `Safely migrated encrypted credential for '${p.providerKey}' to primary encryption key.`,
    });
    report.migrated += 1;
  }

  return report;
}

module.exports = {
  migrateEncryptedProviderCredentials,
};
