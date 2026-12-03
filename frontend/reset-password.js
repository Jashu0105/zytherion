(function () {
  const API_URL = window.ZytherionAPI.API_BASE;
  if (window.ZytherionUI) window.ZytherionUI.wirePasswordToggles(document);
  const alertEl = document.getElementById("alert");

  function showAlert(msg, type) {
    alertEl.textContent = msg;
    alertEl.className = `alert-box ${type}`;
  }

  function getTokenFromURL() {
    return new URLSearchParams(window.location.search).get("token");
  }

  document.getElementById("resetForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = document.getElementById("password").value;
    const confirmPassword = document.getElementById("confirmPassword").value;
    const token = getTokenFromURL();

    if (!token) return showAlert("Invalid or missing reset token.", "error");
    if (password !== confirmPassword) return showAlert("Passwords do not match.", "error");
    if (
      password.length < 8 ||
      !/[A-Z]/.test(password) ||
      !/[0-9]/.test(password) ||
      !/[^A-Za-z0-9\s]/.test(password)
    ) {
      return showAlert(
        "Password must be at least 8 characters and include uppercase, number, and symbol.",
        "error"
      );
    }

    const btn = document.getElementById("submitBtn");
    btn.disabled = true;
    btn.textContent = "Updating...";

    try {
      const res = await fetch(`${API_URL}/api/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAlert(data.message || "Reset failed.", "error");
        return;
      }
      showAlert("Password reset successful! Redirecting to Sign In...", "success");
      setTimeout(() => {
        window.location.href = "login.html";
      }, 1800);
    } catch {
      showAlert("Connection error. Please try again.", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Update Password";
    }
  });

  window.addEventListener("load", () => {
    if (!getTokenFromURL()) {
      showAlert("Invalid or missing reset token.", "error");
    }
  });
})();
