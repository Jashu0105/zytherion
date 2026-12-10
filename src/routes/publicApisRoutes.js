"use strict";

const express = require("express");
const { getCategoryStats, queryPublicApis, loadPublicApisCatalog } = require("../services/publicApisService");

const router = express.Router();

router.get("/public-apis/categories", (req, res) => {
  const catalog = loadPublicApisCatalog();
  res.json({
    source: catalog.source,
    license: catalog.license,
    syncedAt: catalog.syncedAt,
    totalEntries: catalog.entries.length,
    categories: getCategoryStats(),
  });
});

router.get("/public-apis", (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.slice(0, 120) : "";
  const category = typeof req.query.category === "string" ? req.query.category.slice(0, 80) : "";
  const auth = typeof req.query.auth === "string" ? req.query.auth.slice(0, 40) : "all";
  const httpsOnly = req.query.https === "true" || req.query.https === "1";
  const cors = typeof req.query.cors === "string" ? req.query.cors.slice(0, 20) : "all";
  const limit = req.query.limit;
  const offset = req.query.offset;

  const result = queryPublicApis({
    query,
    category,
    auth,
    httpsOnly,
    cors,
    limit,
    offset,
  });

  res.json(result);
});

module.exports = router;
