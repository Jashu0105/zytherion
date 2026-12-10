"use strict";

const fs = require("fs");
const path = require("path");

const CATALOG_PATH = path.join(__dirname, "..", "catalog", "publicApisCatalog.json");

let cachedCatalog = null;

function loadPublicApisCatalog() {
  if (cachedCatalog) return cachedCatalog;
  if (!fs.existsSync(CATALOG_PATH)) {
    cachedCatalog = {
      source: "https://github.com/public-apis/public-apis",
      license: "MIT",
      syncedAt: null,
      categories: [],
      entries: [],
    };
    return cachedCatalog;
  }
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  cachedCatalog = {
    source: raw.source || "https://github.com/public-apis/public-apis",
    license: raw.license || "MIT",
    syncedAt: raw.syncedAt || null,
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    entries: Array.isArray(raw.entries) ? raw.entries : [],
  };
  return cachedCatalog;
}

function getCategoryStats() {
  const catalog = loadPublicApisCatalog();
  const counts = new Map();
  for (const entry of catalog.entries) {
    counts.set(entry.category, (counts.get(entry.category) || 0) + 1);
  }
  return catalog.categories.map((name) => ({
    name,
    count: counts.get(name) || 0,
  }));
}

function queryPublicApis({
  query = "",
  category = "",
  auth = "all",
  httpsOnly = false,
  cors = "all",
  limit = 24,
  offset = 0,
} = {}) {
  const catalog = loadPublicApisCatalog();
  const cleanQuery = String(query || "").trim().toLowerCase();
  const cleanCategory = String(category || "").trim().toLowerCase();
  const cleanAuth = String(auth || "all").trim().toLowerCase();
  const cleanCors = String(cors || "all").trim().toLowerCase();
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 24, 1), 100);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);

  const filtered = catalog.entries.filter((entry) => {
    if (cleanCategory && cleanCategory !== "all" && entry.category.toLowerCase() !== cleanCategory) {
      return false;
    }
    if (cleanAuth === "none" && entry.auth.toLowerCase() !== "none") {
      return false;
    }
    if (cleanAuth === "required" && entry.auth.toLowerCase() === "none") {
      return false;
    }
    if (
      cleanAuth !== "all" &&
      cleanAuth !== "none" &&
      cleanAuth !== "required" &&
      entry.auth.toLowerCase() !== cleanAuth
    ) {
      return false;
    }
    if (httpsOnly && !entry.https) {
      return false;
    }
    if (cleanCors === "yes" && entry.cors !== "Yes") {
      return false;
    }
    if (cleanCors === "no" && entry.cors !== "No") {
      return false;
    }
    if (cleanQuery) {
      const hay = `${entry.name} ${entry.description} ${entry.category} ${entry.auth}`.toLowerCase();
      if (!hay.includes(cleanQuery)) return false;
    }
    return true;
  });

  return {
    source: catalog.source,
    license: catalog.license,
    syncedAt: catalog.syncedAt,
    totalEntries: catalog.entries.length,
    totalCategories: catalog.categories.length,
    filteredCount: filtered.length,
    limit: safeLimit,
    offset: safeOffset,
    categories: getCategoryStats(),
    entries: filtered.slice(safeOffset, safeOffset + safeLimit),
  };
}

module.exports = {
  CATALOG_PATH,
  loadPublicApisCatalog,
  getCategoryStats,
  queryPublicApis,
};
