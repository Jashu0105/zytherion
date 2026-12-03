const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const emailValidator = require("email-validator");
const { body, validationResult } = require("express-validator");
const { Resend } = require("resend");

const config = require("../config/env");
const { db } = require("../db/database");
const {
  loginLimiter,
  registerLimiter,
  passwordResetLimiter,
  generateAccessToken,
  generateRefreshToken,
} = require("../security/auth");
const { hashToken } = require("../security/crypto");
const { validatePasswordStrength } = require("../security/passwordPolicy");
const { provisionUserWorkspace } = require("../services/orgBootstrap");
const { normalizeEmail, findUserByNormalizedEmail } = require("../utils/email");

const router = express.Router();
const resend = config.resendApiKey ? new Resend(config.resendApiKey) : null;

const validateRegister = [
  body("email")
    .trim()
    .toLowerCase()
    .custom((value) => {
      if (!emailValidator.validate(value)) throw new Error("Invalid email format");
      return true;
    }),
  body("password").custom((value) => {
    const check = validatePasswordStrength(value);
    if (!check.valid) throw new Error(check.message);
    return true;
  }),
];

const validateLogin = [
  body("email")
    .trim()
    .toLowerCase()
    .custom((value) => {
      if (!emailValidator.validate(value)) throw new Error("Invalid email format");
      return true;
    }),
  body("password").notEmpty().withMessage("Password is required"),
];

function handleValidationErrors(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      message: errors.array()[0]?.msg || "Validation failed",
      errors: errors.array().map((e) => e.msg),
    });
  }
  next();
}

router.post("/register", registerLimiter, validateRegister, handleValidationErrors, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const { password, name } = req.body;
    const userRepo = db.repo("User");
    const existing = await findUserByNormalizedEmail(userRepo, email);
    if (existing) {
      return res.status(409).json({ message: "Email already registered. Please login." });
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    const verificationToken = jwt.sign({ email }, config.jwtSecret, { expiresIn: "24h" });

    const newUser = await userRepo.create({
      email,
      name: typeof name === "string" ? name.trim().slice(0, 80) : email.split("@")[0],
      password: hashedPassword,
      verified: false,
      verificationToken,
      verificationTokenExpiry: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });

    await provisionUserWorkspace(newUser);

    res.status(201).json({
      message: "Account created successfully! You can sign in right away.",
      requiresEmailVerification: false,
      email,
    });
  } catch (err) {
    console.error("Registration error:", err.message);
    res.status(500).json({ message: "Registration failed. Please try again." });
  }
});

router.get("/verify/:token", async (req, res) => {
  try {
    const decoded = jwt.verify(req.params.token, config.jwtSecret);
    const userRepo = db.repo("User");
    const user = await findUserByNormalizedEmail(userRepo, decoded.email);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.verified) return res.status(400).json({ message: "Email already verified" });

    await userRepo.updateOne(
      { _id: user._id },
      { verified: true, verificationToken: null, verificationTokenExpiry: null }
    );
    res.json({ message: "Email verified successfully!", redirectUrl: "/login.html" });
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(400).json({ message: "Verification link expired." });
    }
    res.status(400).json({ message: "Invalid verification token" });
  }
});

function timingSafeTokenMatch(stored, candidate) {
  if (typeof stored !== "string" || typeof candidate !== "string") return false;
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const FORGOT_PASSWORD_ACK =
  "If an account exists for that email, a password reset link has been sent.";

router.post("/login", loginLimiter, validateLogin, handleValidationErrors, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const { password } = req.body;
    const userRepo = db.repo("User");
    const user = await findUserByNormalizedEmail(userRepo, email);
    if (!user) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const organizationId = await provisionUserWorkspace(user);
    const accessToken = generateAccessToken(user._id, user.email, { organizationId });
    const refreshToken = generateRefreshToken(user._id);
    const refreshTokenHash = hashToken(refreshToken);

    await userRepo.updateOne(
      { _id: user._id },
      {
        refreshToken: refreshTokenHash,
        lastLogin: new Date().toISOString(),
        defaultOrganizationId: organizationId,
      }
    );

    const org = await db.repo("Organization").findById(organizationId);
    const membership = await db.repo("OrganizationMembership").findOne({
      organizationId: String(organizationId),
      userId: String(user._id),
    });

    res.json({
      message: "Login successful!",
      accessToken,
      refreshToken,
      expiresIn: 14400,
      user: {
        id: String(user._id),
        email: user.email,
        name: user.name || user.email.split("@")[0],
        verified: user.verified,
        organizationId: String(organizationId),
        organizationName: org?.name || "Zytherion Technologies",
        role: membership?.role || "owner",
      },
    });
  } catch (err) {
    console.error("Login error:", err.message);
    res.status(500).json({ message: "Login failed. Please try again." });
  }
});

router.post("/refresh", async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken || typeof refreshToken !== "string") {
      return res.status(401).json({ message: "Refresh token required" });
    }

    const decoded = jwt.verify(refreshToken, config.refreshTokenSecret);
    const user = await db.repo("User").findById(decoded.id);
    if (!user || !user.refreshToken) {
      return res.status(401).json({ message: "Invalid refresh token" });
    }

    const incomingHash = hashToken(refreshToken);
    const matchesHashed = timingSafeTokenMatch(user.refreshToken, incomingHash);
    // Safe legacy plaintext transition: allow matching legacy non-hex token once and rotate to SHA-256 hash
    const matchesLegacyPlaintext =
      !/^[a-f0-9]{64}$/.test(user.refreshToken) &&
      timingSafeTokenMatch(user.refreshToken, refreshToken);

    if (!matchesHashed && !matchesLegacyPlaintext) {
      return res.status(401).json({ message: "Invalid refresh token" });
    }

    const organizationId = await provisionUserWorkspace(user);
    const newAccessToken = generateAccessToken(user._id, user.email, { organizationId });
    const rotatedRefreshToken = generateRefreshToken(user._id);
    const rotatedRefreshHash = hashToken(rotatedRefreshToken);
    await db.repo("User").updateOne(
      { _id: user._id },
      { refreshToken: rotatedRefreshHash }
    );

    res.json({
      message: "Token refreshed",
      accessToken: newAccessToken,
      refreshToken: rotatedRefreshToken,
      expiresIn: 14400,
    });
  } catch (err) {
    res.status(401).json({ message: "Refresh token invalid or expired. Please login again." });
  }
});

router.post("/forgot-password", passwordResetLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(400).json({ message: "Email is required" });

    const userRepo = db.repo("User");
    const user = await findUserByNormalizedEmail(userRepo, email);
    if (!user) {
      // Perform comparable token hash generation work without leaking account existence
      hashToken(crypto.randomBytes(32).toString("hex"));
      return res.status(200).json({ message: FORGOT_PASSWORD_ACK });
    }

    const rawResetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenHash = hashToken(rawResetToken);
    const resetTokenExpiry = new Date(Date.now() + 3600000).toISOString();
    await userRepo.updateOne(
      { _id: user._id },
      { resetToken: resetTokenHash, resetTokenExpiry }
    );

    if (resend) {
      const resetLink = `${config.frontendUrl}/reset-password.html?token=${rawResetToken}`;
      await resend.emails.send({
        from: "noreply@zytherion.app",
        to: user.email,
        subject: "Zytherion AI - Reset Your Password",
        html: `<p>Click to reset your password (expires in 1 hour): <a href="${resetLink}">${resetLink}</a></p>`,
      });
    }

    res.status(200).json({ message: FORGOT_PASSWORD_ACK });
  } catch (err) {
    console.error("Forgot password error:", err.message);
    res.status(500).json({ message: "Error sending reset email" });
  }
});

router.post("/reset-password", passwordResetLimiter, async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      return res.status(400).json({ message: "Token and password required" });
    }
    const check = validatePasswordStrength(password);
    if (!check.valid) {
      return res.status(400).json({ message: check.message, errors: check.errors });
    }
    const tokenHash = hashToken(token);
    const userRepo = db.repo("User");
    const user = await userRepo.findOne({
      resetToken: tokenHash,
      resetTokenExpiry: { $gt: new Date().toISOString() },
    });
    if (!user) {
      return res.status(400).json({ message: "Invalid or expired reset token" });
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    await userRepo.updateOne(
      { _id: user._id },
      {
        password: hashedPassword,
        resetToken: null,
        resetTokenExpiry: null,
        refreshToken: null,
      }
    );
    res.status(200).json({ message: "Password reset successful" });
  } catch (err) {
    console.error("Reset password error:", err.message);
    res.status(500).json({ message: "Error resetting password" });
  }
});

module.exports = router;
