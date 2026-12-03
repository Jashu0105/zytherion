const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const config = require("../config/env");
const { db } = require("../db/database");
const { normalizeEmail } = require("../utils/email");

const PRIMARY_PLATFORM_ADMIN_EMAIL = "jaswanth95733@gmail.com";

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { message: "Too many login attempts. Please try again after 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => config.nodeEnv === "test",
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { message: "Too many accounts created from this IP. Try again later." },
  skip: () => config.nodeEnv !== "production",
});

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 45,
  message: { message: "Too many messages. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { message: "Too many administrative requests. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { message: "Too many password reset requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => config.nodeEnv === "test",
});

function generateAccessToken(userId, email, extra = {}) {
  return jwt.sign(
    { id: String(userId), email, ...extra },
    config.jwtSecret,
    { expiresIn: "4h" }
  );
}

function generateRefreshToken(userId) {
  return jwt.sign(
    { id: String(userId), jti: crypto.randomBytes(12).toString("hex") },
    config.refreshTokenSecret,
    {
      expiresIn: "14d",
    }
  );
}

function authenticateToken(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) {
    return res.status(401).json({ message: "Authentication required. Missing access token." });
  }
  jwt.verify(token, config.jwtSecret, (err, decoded) => {
    if (err) {
      return res.status(401).json({ message: "Invalid or expired session token." });
    }
    req.user = decoded;
    next();
  });
}

/**
 * Resolves and enforces organization membership & isolation on every protected org/workspace request.
 */
async function attachOrganizationContext(req, res, next) {
  try {
    const userId = String(req.user.id);
    const requestedOrgId = req.headers["x-organization-id"] || req.query.organizationId || null;
    const memberships = await db.repo("OrganizationMembership").find({
      userId,
      status: "active",
    });

    if (!memberships.length) {
      return res.status(403).json({ message: "No active organization membership found for user." });
    }

    const user = await db.repo("User").findById(userId);
    if (!user) {
      return res.status(401).json({ message: "Invalid session user." });
    }

    let membership = null;
    if (requestedOrgId) {
      membership = memberships.find((m) => String(m.organizationId) === String(requestedOrgId));
      if (!membership) {
        return res.status(403).json({ message: "Access denied for requested organization." });
      }
    } else {
      if (user?.defaultOrganizationId) {
        membership = memberships.find(
          (m) => String(m.organizationId) === String(user.defaultOrganizationId)
        );
      }
      if (!membership) {
        membership = memberships[0];
      }
    }

    const organization = await db.repo("Organization").findById(membership.organizationId);
    if (!organization) {
      return res.status(404).json({ message: "Organization not found." });
    }

    req.authUser = user;
    req.org = organization;
    req.membership = membership;
    req.organizationId = String(organization._id);
    req.isPlatformAdmin = isPlatformAdminUser(user, membership);
    next();
  } catch (err) {
    console.error("Organization context error:", err.message);
    res.status(500).json({ message: "Failed to resolve workspace organization." });
  }
}

/**
 * Checks whether the authenticated user is the authorized platform administrator
 * (not merely the owner of an isolated personal workspace).
 */
function isPlatformAdminUser(user, membership) {
  if (!user) return false;
  const role = membership?.role;
  if (!["owner", "admin"].includes(role)) return false;

  const userEmail = normalizeEmail(user.email);
  const configuredEmail = normalizeEmail(config.adminEmail);
  const configuredUserId = config.adminUserId ? String(config.adminUserId).trim() : "";

  const isPrimaryAdmin = userEmail === PRIMARY_PLATFORM_ADMIN_EMAIL;
  const isConfiguredEmailMatch =
    Boolean(configuredEmail) &&
    configuredEmail !== "developer@zytherion.ai" &&
    !/your_|example|changeme/i.test(configuredEmail) &&
    userEmail === configuredEmail;
  const isConfiguredUserIdMatch =
    Boolean(configuredUserId) && String(user._id) === configuredUserId;

  return isPrimaryAdmin || isConfiguredEmailMatch || isConfiguredUserIdMatch;
}

async function requirePlatformAdmin(req, res, next) {
  try {
    const user = req.authUser || (await db.repo("User").findById(String(req.user?.id || "")));
    if (!isPlatformAdminUser(user, req.membership)) {
      return res.status(403).json({
        message: "Administrator privileges required for provider configuration and API key management.",
      });
    }
    req.isPlatformAdmin = true;
    next();
  } catch (err) {
    res.status(403).json({ message: "Administrator authorization verification failed." });
  }
}

function requireOrgRole(...allowedRoles) {
  return (req, res, next) => {
    const role = req.membership?.role;
    if (!role || !allowedRoles.includes(role)) {
      return res.status(403).json({
        message: "Insufficient organization permissions for this administrative action.",
      });
    }
    next();
  };
}

async function recordAuditLog({
  organizationId,
  actorUserId = null,
  actorEmail = "system",
  action,
  resourceType,
  resourceId = null,
  summary,
  metadata = {},
  ipAddress = null,
}) {
  try {
    await db.repo("AuditLog").create({
      organizationId: String(organizationId),
      actorUserId: actorUserId ? String(actorUserId) : null,
      actorEmail,
      action,
      resourceType,
      resourceId: resourceId ? String(resourceId) : null,
      summary,
      metadata,
      ipAddress,
    });
  } catch (err) {
    console.error("Failed to record audit log:", err.message);
  }
}

module.exports = {
  loginLimiter,
  registerLimiter,
  chatLimiter,
  adminLimiter,
  passwordResetLimiter,
  generateAccessToken,
  generateRefreshToken,
  authenticateToken,
  attachOrganizationContext,
  requireOrgRole,
  requirePlatformAdmin,
  isPlatformAdminUser,
  recordAuditLog,
};
