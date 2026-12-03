(function () {
  const API_URL = window.ZytherionAPI.API_BASE;
  const alertEl = document.getElementById("alert");

  function showAlert(msg, type) {
    alertEl.textContent = msg;
    alertEl.className = `alert-box ${type}`;
  }

  document.getElementById("forgotForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("email").value.trim();
    const btn = document.getElementById("submitBtn");
    btn.disabled = true;
    btn.textContent = "Sending...";

    try {
      const res = await fetch(`${API_URL}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAlert(data.message || "Error sending reset link", "error");
        return;
      }
      showAlert("If your email exists, a reset link has been sent (valid for 1 hour).", "success");
      setTimeout(() => {
        window.location.href = "login.html";
      }, 2500);
    } catch {
      showAlert("Connection error. Please try again.", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Send Reset Link";
    }
  });
})();
