function validatePasswordStrength(password) {
  const errors = [];
  if (typeof password !== "string" || password.length < 8) {
    errors.push("Password must be at least 8 characters");
  }
  if (typeof password === "string") {
    if (!/[A-Z]/.test(password)) {
      errors.push("Password must contain at least one uppercase letter");
    }
    if (!/[0-9]/.test(password)) {
      errors.push("Password must contain at least one number");
    }
    if (!/[^A-Za-z0-9\s]/.test(password)) {
      errors.push("Password must contain at least one special character");
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    message: errors[0] || null,
  };
}

module.exports = {
  validatePasswordStrength,
};
