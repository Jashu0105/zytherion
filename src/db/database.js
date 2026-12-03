const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mongoose = require("mongoose");
const config = require("../config/env");
const { getMongooseModels } = require("./schemas");

const STORE_FILE = path.join(config.dataDir, "zytherion-db.json");

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getNestedValue(obj, keyPath) {
  return keyPath.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function matchesFilter(doc, filter = {}) {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(condition)) {
      if (!condition.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const value = getNestedValue(doc, key);
    if (condition && typeof condition === "object" && !Array.isArray(condition) && !(condition instanceof Date)) {
      if ("$gt" in condition && !(new Date(value) > new Date(condition.$gt))) return false;
      if ("$gte" in condition && !(new Date(value) >= new Date(condition.$gte))) return false;
      if ("$lt" in condition && !(new Date(value) < new Date(condition.$lt))) return false;
      if ("$lte" in condition && !(new Date(value) <= new Date(condition.$lte))) return false;
      if ("$ne" in condition && String(value) === String(condition.$ne)) return false;
      if ("$in" in condition && !condition.$in.map(String).includes(String(value))) return false;
      if ("$regex" in condition) {
        const re = new RegExp(condition.$regex, condition.$options || "");
        if (!re.test(String(value || ""))) return false;
      }
      continue;
    }
    if (condition === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (String(value) !== String(condition)) {
      return false;
    }
  }
  return true;
}

class LocalStore {
  constructor(filePath) {
    this.filePath = filePath;
    ensureDir(path.dirname(filePath));
    this.data = this._load();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }

  _save() {
    ensureDir(path.dirname(this.filePath));
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  _col(name) {
    if (!this.data[name]) {
      this.data[name] = [];
    }
    return this.data[name];
  }

  collection(name) {
    const store = this;
    return {
      async find(filter = {}, options = {}) {
        let rows = store._col(name).filter((d) => matchesFilter(d, filter));
        if (options.sort) {
          const [[sortKey, sortDir]] = Object.entries(options.sort);
          rows = [...rows].sort((a, b) => {
            const av = getNestedValue(a, sortKey);
            const bv = getNestedValue(b, sortKey);
            if (av === bv) return 0;
            if (av == null) return 1;
            if (bv == null) return -1;
            return (av > bv ? 1 : -1) * (sortDir >= 0 ? 1 : -1);
          });
        }
        if (options.limit) {
          rows = rows.slice(0, options.limit);
        }
        return rows.map((r) => structuredClone(r));
      },
      async findOne(filter = {}) {
        const found = store._col(name).find((d) => matchesFilter(d, filter));
        return found ? structuredClone(found) : null;
      },
      async findById(id) {
        if (!id) return null;
        const found = store._col(name).find((d) => String(d._id) === String(id));
        return found ? structuredClone(found) : null;
      },
      async create(doc) {
        const now = new Date().toISOString();
        const record = {
          _id: doc._id ? String(doc._id) : generateObjectId(),
          ...structuredClone(doc),
          createdAt: doc.createdAt || now,
          updatedAt: now,
        };
        store._col(name).push(record);
        store._save();
        return structuredClone(record);
      },
      async updateOne(filter, update) {
        const col = store._col(name);
        const idx = col.findIndex((d) => matchesFilter(d, filter));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        const patch = update.$set ? update.$set : update;
        const cleanPatch = Object.fromEntries(
          Object.entries(patch).filter(([, v]) => v !== undefined)
        );
        col[idx] = {
          ...col[idx],
          ...structuredClone(cleanPatch),
          updatedAt: new Date().toISOString(),
        };
        if (update.$inc) {
          for (const [k, delta] of Object.entries(update.$inc)) {
            col[idx][k] = Number(col[idx][k] || 0) + Number(delta);
          }
        }
        store._save();
        return { matchedCount: 1, modifiedCount: 1 };
      },
      async findOneAndUpdate(filter, update, options = {}) {
        const col = store._col(name);
        const idx = col.findIndex((d) => matchesFilter(d, filter));
        const patch = update.$set ? update.$set : update;
        const cleanPatch = Object.fromEntries(
          Object.entries(patch).filter(([, v]) => v !== undefined)
        );
        if (idx === -1) {
          if (!options.upsert) return null;
          const now = new Date().toISOString();
          const created = {
            _id: generateObjectId(),
            ...structuredClone(filter),
            ...structuredClone(cleanPatch),
            createdAt: now,
            updatedAt: now,
          };
          col.push(created);
          store._save();
          return structuredClone(created);
        }
        col[idx] = {
          ...col[idx],
          ...structuredClone(cleanPatch),
          updatedAt: new Date().toISOString(),
        };
        store._save();
        return structuredClone(col[idx]);
      },
      async deleteOne(filter) {
        const col = store._col(name);
        const idx = col.findIndex((d) => matchesFilter(d, filter));
        if (idx === -1) return { deletedCount: 0 };
        col.splice(idx, 1);
        store._save();
        return { deletedCount: 1 };
      },
      async deleteMany(filter) {
        const col = store._col(name);
        const before = col.length;
        store.data[name] = col.filter((d) => !matchesFilter(d, filter));
        store._save();
        return { deletedCount: before - store.data[name].length };
      },
      async countDocuments(filter = {}) {
        return store._col(name).filter((d) => matchesFilter(d, filter)).length;
      },
    };
  }
}

class DatabaseManager {
  constructor() {
    this.mode = "initializing";
    this.reason = null;
    this.mongooseModels = null;
    this.localStore = null;
  }

  async connect() {
    const isProd = String(config.nodeEnv || "development").trim().toLowerCase() === "production";
    if (typeof config.validateRuntimeSecurityConfig === "function") {
      config.validateRuntimeSecurityConfig();
    }

    if (config.mongoUri) {
      try {
        await mongoose.connect(config.mongoUri, {
          serverSelectionTimeoutMS: 5000,
          autoIndex: false,
        });
        this.mongooseModels = getMongooseModels();
        // Verify we actually have query/auth permission on MongoDB
        await this.mongooseModels.User.estimatedDocumentCount();
        this.mode = "mongodb";
        this.reason = null;
        this.localStore = null;
        console.log("✅ MongoDB connected and authenticated");
        return this.mode;
      } catch (err) {
        this.reason = err.message;
        try {
          if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
          }
        } catch {
          // ignore disconnect cleanup error
        }
        if (isProd) {
          this.mode = "error";
          this.localStore = null;
          throw new Error(
            `Production MongoDB connection failed (LocalStore fallback disabled in production): ${err.message}`
          );
        }
        console.warn(`⚠️ MongoDB unavailable (${err.message}). Using local persistent store at ${STORE_FILE}`);
      }
    } else {
      this.reason = "MONGO_URI not configured";
      if (isProd) {
        this.mode = "error";
        this.localStore = null;
        throw new Error("MONGO_URI is required in production (LocalStore fallback disabled in production).");
      }
    }

    this.localStore = new LocalStore(STORE_FILE);
    this.mode = "local_persistent";
    return this.mode;
  }

  repo(modelName) {
    if (this.mode === "mongodb" && this.mongooseModels?.[modelName]) {
      const Model = this.mongooseModels[modelName];
      return {
        async find(filter = {}, options = {}) {
          let q = Model.find(filter);
          if (options.sort) q = q.sort(options.sort);
          if (options.limit) q = q.limit(options.limit);
          if (options.select) q = q.select(options.select);
          return q.lean();
        },
        async findOne(filter = {}, options = {}) {
          let q = Model.findOne(filter);
          if (options.select) q = q.select(options.select);
          return q.lean();
        },
        async findById(id, options = {}) {
          if (!id) return null;
          let q = Model.findById(id);
          if (options.select) q = q.select(options.select);
          return q.lean();
        },
        async create(doc) {
          const created = await Model.create(doc);
          return created.toObject();
        },
        async updateOne(filter, update) {
          return Model.updateOne(filter, update);
        },
        async findOneAndUpdate(filter, update, options = {}) {
          return Model.findOneAndUpdate(filter, update, { new: true, ...options }).lean();
        },
        async deleteOne(filter) {
          return Model.deleteOne(filter);
        },
        async deleteMany(filter) {
          return Model.deleteMany(filter);
        },
        async countDocuments(filter = {}) {
          return Model.countDocuments(filter);
        },
      };
    }

    if (!this.localStore) {
      this.localStore = new LocalStore(STORE_FILE);
    }
    return this.localStore.collection(modelName);
  }

  getStatus() {
    return {
      mode: this.mode,
      mongoConfigured: Boolean(config.mongoUri),
      fallbackReason: this.reason,
    };
  }
}

const db = new DatabaseManager();

module.exports = {
  db,
  DatabaseManager,
  generateObjectId,
};
