/**
 * Canonical email normalization and case-insensitive lookup utilities
 * shared across auth routes, bootstrap ownership checks, and migration scripts.
 */

function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  return email.trim().toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildExactEmailRegex(email, allowSurroundingWhitespace = false) {
  const normalized = normalizeEmail(email);
  const pattern = allowSurroundingWhitespace
    ? `^\\s*${escapeRegExp(normalized)}\\s*$`
    : `^${escapeRegExp(normalized)}$`;
  return {
    $regex: pattern,
    $options: "i",
  };
}

/**
 * Finds a user record by email case-insensitively and whitespace-insensitively.
 * Supports both Mongoose repositories and LocalStore without mutating existing records.
 */
async function findUserByNormalizedEmail(userRepo, email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;

  const exact = await userRepo.findOne({ email: normalized });
  if (exact) return exact;

  return userRepo.findOne({
    email: buildExactEmailRegex(normalized, true),
  });
}

module.exports = {
  normalizeEmail,
  escapeRegExp,
  buildExactEmailRegex,
  findUserByNormalizedEmail,
};
