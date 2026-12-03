const express = require("express");
const {
  authenticateToken,
  attachOrganizationContext,
} = require("../security/auth");
const { getUsageSummary } = require("../services/usageService");

const router = express.Router();

router.use(authenticateToken, attachOrganizationContext);

router.get("/usage/summary", async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const scope = req.query.scope === "organization" && ["owner", "admin"].includes(req.membership.role)
      ? null
      : String(req.user.id);

    const summary = await getUsageSummary(req.organizationId, {
      userId: scope,
      days,
    });
    res.json(summary);
  } catch (err) {
    console.error("Usage summary error:", err.message);
    res.status(500).json({ message: "Failed to load usage summary." });
  }
});

module.exports = router;
