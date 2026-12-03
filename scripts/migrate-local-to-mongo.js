#!/usr/bin/env node
/**
 * Zytherion AI — Idempotent LocalStore JSON -> MongoDB Atlas Migration Script
 *
 * USAGE:
 *   Dry-run (read-only validation, default):
 *     node scripts/migrate-local-to-mongo.js --dry-run
 *
 *   Execute migration (inserts missing records without overwriting existing MongoDB docs):
 *     node scripts/migrate-local-to-mongo.js --execute
 *
 * ROLLBACK PROCEDURE:
 *   1. Before running --execute, create a backup copy of data/zytherion-db.json and snapshot MongoDB Atlas.
 *   2. Do NOT delete data/zytherion-db.json until post-migration verification passes.
 *   3. To roll back immediately, revert MONGO_URI (or remove credentials to re-enable LocalStore fallback)
 *      or restore the pre-migration MongoDB Atlas snapshot and restart the server.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const config = require("../src/config/env");
const { getMongooseModels } = require("../src/db/schemas");
const { decryptSecretDetailed } = require("../src/security/crypto");
const { normalizeEmail, buildExactEmailRegex } = require("../src/utils/email");

const COLLECTION_ORDER = [
  "User",
  "Organization",
  "OrganizationMembership",
  "OrganizationSettings",
  "AIProvider",
  "AIModel",
  "AgentConfiguration",
  "Project",
  "Conversation",
  "Message",
  "FileAttachment",
  "UsageRecord",
  "UserPreferences",
  "AuditLog",
];

const UNIQUE_KEY_EXTRACTORS = {
  User: (d) => `email:${normalizeEmail(d.email)}`,
  Organization: (d) => `slug:${String(d.slug || "").toLowerCase().trim()}`,
  OrganizationMembership: (d) => `org_user:${d.organizationId}:${d.userId}`,
  OrganizationSettings: (d) => `org:${d.organizationId}`,
  AIProvider: (d) => `org_prov:${d.organizationId}:${d.providerKey}`,
  AIModel: (d) => `org_prov_model:${d.organizationId}:${d.providerKey}:${d.modelIdentifier}`,
  AgentConfiguration: (d) => `org_slug:${d.organizationId}:${d.slug}`,
  UserPreferences: (d) => `user:${d.userId}`,
};

function toMongoDoc(doc) {
  const cloned = structuredClone(doc);
  if (cloned._id && /^[a-f0-9]{24}$/i.test(String(cloned._id))) {
    cloned._id = new mongoose.Types.ObjectId(String(cloned._id));
  }
  return cloned;
}

function detectLocalDuplicates(storeData) {
  const duplicates = [];
  for (const [col, extractor] of Object.entries(UNIQUE_KEY_EXTRACTORS)) {
    const docs = storeData[col] || [];
    const seen = new Map();
    for (const doc of docs) {
      const key = extractor(doc);
      if (seen.has(key)) {
        duplicates.push({ collection: col, uniqueKey: key, ids: [seen.get(key), doc._id] });
      } else {
        seen.set(key, doc._id);
      }
    }
  }
  return duplicates;
}

async function findExistingByUniqueKey(name, mongoDoc, Model) {
  if (!UNIQUE_KEY_EXTRACTORS[name]) return null;
  if (name === "User") {
    return Model.findOne({ email: buildExactEmailRegex(mongoDoc.email, true) }).lean();
  }
  if (name === "Organization") {
    return Model.findOne({ slug: String(mongoDoc.slug || "").toLowerCase().trim() }).lean();
  }
  if (name === "OrganizationMembership") {
    return Model.findOne({ organizationId: mongoDoc.organizationId, userId: mongoDoc.userId }).lean();
  }
  if (name === "OrganizationSettings") {
    return Model.findOne({ organizationId: mongoDoc.organizationId }).lean();
  }
  if (name === "AIProvider") {
    return Model.findOne({ organizationId: mongoDoc.organizationId, providerKey: mongoDoc.providerKey }).lean();
  }
  if (name === "AIModel") {
    return Model.findOne({
      organizationId: mongoDoc.organizationId,
      providerKey: mongoDoc.providerKey,
      modelIdentifier: mongoDoc.modelIdentifier,
    }).lean();
  }
  if (name === "AgentConfiguration") {
    return Model.findOne({ organizationId: mongoDoc.organizationId, slug: mongoDoc.slug }).lean();
  }
  if (name === "UserPreferences") {
    return Model.findOne({ userId: mongoDoc.userId }).lean();
  }
  return null;
}

/**
 * Migrates documents cleanly from source LocalStore data using target model wrappers.
 * Never alters indexes, deletes records, or overwrites existing records.
 */
async function executeInsertOnlyMigration({ storeData, models, dryRun = true }) {
  const summary = {};
  for (const name of COLLECTION_ORDER) {
    const Model = models[name];
    const docs = storeData[name] || [];
    let inserted = 0;
    let skipped = 0;

    for (const raw of docs) {
      const mongoDoc = toMongoDoc(raw);
      const existingById = await Model.findById(mongoDoc._id).lean();
      const existingByUnique = existingById
        ? null
        : await findExistingByUniqueKey(name, mongoDoc, Model);

      if (existingById || existingByUnique) {
        skipped += 1;
        continue;
      }

      if (!dryRun) {
        await Model.create(mongoDoc);
        inserted += 1;
      }
    }

    const finalCount = await Model.countDocuments();
    summary[name] = { source: docs.length, inserted, skipped, targetTotal: finalCount };
  }
  return summary;
}

async function runMigration() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--overwrite") || args.has("--allow-overwrite")) {
    throw new Error("Overwrite mode is disabled for safety. Migration preserves all existing target documents.");
  }
  const isExecute = args.has("--execute");
  const isDryRun = !isExecute || args.has("--dry-run");

  const storeFile = path.join(config.dataDir, "zytherion-db.json");
  if (!fs.existsSync(storeFile)) {
    throw new Error(`LocalStore file not found at ${storeFile}`);
  }

  const storeData = JSON.parse(fs.readFileSync(storeFile, "utf8"));
  const models = getMongooseModels();

  console.log(`Mode: ${isDryRun ? "DRY-RUN (no writes)" : "EXECUTE"}`);
  console.log(`Source file: ${storeFile}`);

  // 1. Source counts & duplicate detection
  const sourceCounts = {};
  for (const name of COLLECTION_ORDER) {
    sourceCounts[name] = (storeData[name] || []).length;
  }
  console.log("Source collection counts:", sourceCounts);

  const duplicates = detectLocalDuplicates(storeData);
  if (duplicates.length > 0) {
    console.error("Duplicate unique keys detected in source LocalStore:", duplicates);
    process.exitCode = 1;
    return;
  }
  console.log("Duplicate index check: 0 source duplicates detected.");

  // 2. Encrypted credential integrity check
  const encryptedProviders = (storeData.AIProvider || []).filter((p) => p.encryptedApiKey);
  for (const p of encryptedProviders) {
    const res = decryptSecretDetailed(p.encryptedApiKey);
    if (res.plaintext === null) {
      throw new Error(`Cannot decrypt encryptedApiKey for provider '${p.providerKey}' with current key config.`);
    }
  }
  console.log(`Encrypted credential check: ${encryptedProviders.length} persisted key(s) verified.`);

  // 3. Mongoose schema validation on all source documents
  let validationErrors = 0;
  for (const name of COLLECTION_ORDER) {
    const Model = models[name];
    const docs = storeData[name] || [];
    for (const raw of docs) {
      try {
        const instance = new Model(toMongoDoc(raw));
        await instance.validate();
      } catch (err) {
        validationErrors += 1;
        console.error(`Schema validation error in ${name} (_id=${raw._id}):`, err.message);
      }
    }
  }
  if (validationErrors > 0) {
    throw new Error(`Schema validation failed for ${validationErrors} document(s).`);
  }
  console.log("Mongoose schema validation: all source documents valid.");

  // 4. MongoDB connectivity & conflict check
  if (!config.mongoUri) {
    if (isDryRun) {
      console.log("MONGO_URI is empty; skipping live MongoDB target check in dry-run.");
      return;
    }
    throw new Error("MONGO_URI is required to execute migration.");
  }

  try {
    let existingColNames = new Set();
    try {
      await mongoose.connect(config.mongoUri, {
        serverSelectionTimeoutMS: 6000,
        autoIndex: false,
        autoCreate: false,
      });
      const colInfos = await mongoose.connection.db.listCollections().toArray();
      existingColNames = new Set(colInfos.map((c) => c.name));
      console.log("MongoDB target authenticated successfully.");
    } catch (err) {
      if (isDryRun) {
        console.warn(`MongoDB target check skipped in dry-run (${err.message}). Provide authenticated MONGO_URI before --execute.`);
        return;
      }
      throw new Error(`MongoDB target authentication/connection failed: ${err.message}`);
    }

    if (isDryRun) {
      const targetCounts = {};
      for (const name of COLLECTION_ORDER) {
        const colName = models[name].collection.name;
        targetCounts[name] = existingColNames.has(colName)
          ? await mongoose.connection.db.collection(colName).countDocuments()
          : 0;
      }
      console.log("Target MongoDB existing counts (dry-run):", targetCounts);
      console.log("Dry-run completed with 0 modifications.");
      return;
    }

    // EXECUTE MODE (only when explicitly invoked with --execute)
    // Index safety: never create, drop, or alter indexes (no syncIndexes) during data migration.
    const summary = await executeInsertOnlyMigration({ storeData, models, dryRun: false });
    console.log("Migration execution summary:", summary);
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error("Migration script failed:", err.message);
    process.exit(1);
  });
}

module.exports = {
  COLLECTION_ORDER,
  UNIQUE_KEY_EXTRACTORS,
  detectLocalDuplicates,
  executeInsertOnlyMigration,
  findExistingByUniqueKey,
  toMongoDoc,
};
