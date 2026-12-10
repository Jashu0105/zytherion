#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const axios = require("axios");

const SOURCE_REPO = "https://github.com/public-apis/public-apis";
const RAW_README_URL = "https://raw.githubusercontent.com/public-apis/public-apis/master/README.md";
const OUTPUT_PATH = path.join(__dirname, "..", "src", "catalog", "publicApisCatalog.json");
const FRONTEND_OUTPUT_PATH = path.join(__dirname, "..", "frontend", "catalog", "public-apis.json");

function stripBackticks(value) {
  return String(value || "").replace(/^`+|`+$/g, "").trim();
}

function normalizeAuth(raw) {
  const clean = stripBackticks(raw);
  if (!clean || clean.toLowerCase() === "no") return "None";
  return clean;
}

function parsePublicApisMarkdown(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  let currentCategory = null;
  const entries = [];
  const categorySet = new Set();

  for (const line of lines) {
    const h3Match = line.match(/^###\s+(.+?)\s*$/);
    if (h3Match) {
      const heading = h3Match[1].trim();
      currentCategory = heading === "APILayer APIs" ? null : heading;
      continue;
    }

    if (!currentCategory || !line.startsWith("| [")) continue;

    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 5) continue;

    const linkMatch = cells[0].match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (!linkMatch) continue;

    const name = linkMatch[1].trim();
    const url = linkMatch[2].trim();
    const description = cells[1];
    const auth = normalizeAuth(cells[2]);
    const https = cells[3].toLowerCase() === "yes";
    const corsRaw = cells[4].toLowerCase();
    const cors = corsRaw === "yes" ? "Yes" : corsRaw === "no" ? "No" : "Unknown";

    categorySet.add(currentCategory);
    entries.push({
      name,
      url,
      description,
      auth,
      https,
      cors,
      category: currentCategory,
    });
  }

  return {
    source: SOURCE_REPO,
    license: "MIT",
    syncedAt: new Date().toISOString(),
    categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
    entries,
  };
}

async function syncPublicApisCatalog() {
  const response = await axios.get(RAW_README_URL, {
    timeout: 20000,
    responseType: "text",
  });
  const catalog = parsePublicApisMarkdown(response.data);
  if (!catalog.entries.length) {
    throw new Error("Parsed 0 entries from public-apis README.md");
  }
  const serialized = JSON.stringify(catalog);
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, serialized, "utf8");
  fs.mkdirSync(path.dirname(FRONTEND_OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(FRONTEND_OUTPUT_PATH, serialized, "utf8");
  return catalog;
}

if (require.main === module) {
  syncPublicApisCatalog()
    .then((catalog) => {
      console.log(
        `Synced ${catalog.entries.length} public APIs across ${catalog.categories.length} categories to ${OUTPUT_PATH}`
      );
    })
    .catch((err) => {
      console.error("Failed to sync public-apis catalog:", err.message);
      process.exit(1);
    });
}

module.exports = {
  SOURCE_REPO,
  RAW_README_URL,
  OUTPUT_PATH,
  FRONTEND_OUTPUT_PATH,
  parsePublicApisMarkdown,
  syncPublicApisCatalog,
};
