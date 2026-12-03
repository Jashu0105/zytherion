(function () {
  "use strict";

  const { apiJson } = window.ZytherionAPI;
  const UI = window.ZytherionUI;

  UI.wirePasswordToggles(document);

  async function loadProfile() {
    try {
      const res = await apiJson("/api/user/profile");
      const manageProvidersLink = document.getElementById("profileManageProvidersLink");
      if (manageProvidersLink) {
        if (res.permissions?.canManageProviders) {
          manageProvidersLink.hidden = false;
        } else {
          manageProvidersLink.remove();
        }
      }
      document.getElementById("nameVal").textContent = res.user.name || "Developer";
      document.getElementById("emailVal").textContent = res.user.email;
      document.getElementById("orgVal").textContent = res.organization?.name || "Zytherion Technologies";
      document.getElementById("roleVal").textContent = (res.organization?.role || "owner").toUpperCase();
      document.getElementById("ageVal").textContent = res.user.accountAge || "1 day";
      document.getElementById("loginVal").textContent = res.user.lastLogin
        ? new Date(res.user.lastLogin).toLocaleString()
        : "Current session";
      const badge = document.getElementById("verifiedBadge");
      if (res.user.verified) {
        badge.className = "z-badge available";
        badge.textContent = "Email Verified";
      } else {
        badge.className = "z-badge warning";
        badge.textContent = "Unverified";
      }
    } catch (err) {
      UI.toast(err.message, { type: "error" });
    }
  }

  document.getElementById("copyProfileEmailBtn").addEventListener("click", (e) => {
    const email = document.getElementById("emailVal").textContent;
    if (email && email !== "Loading...") {
      UI.copyText(email, e.currentTarget, "Email copied");
    }
  });

  document.getElementById("updatePasswordBtn").addEventListener("click", async () => {
    const btn = document.getElementById("updatePasswordBtn");
    btn.disabled = true;
    btn.classList.add("is-loading");
    try {
      const res = await apiJson("/api/user/change-password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: document.getElementById("currentPassword").value,
          newPassword: document.getElementById("newPassword").value,
          confirmPassword: document.getElementById("confirmPassword").value,
        }),
      });
      UI.toast(res.message, { type: "success" });
      document.getElementById("currentPassword").value = "";
      document.getElementById("newPassword").value = "";
      document.getElementById("confirmPassword").value = "";
    } catch (err) {
      UI.toast(err.message, { type: "error" });
    } finally {
      btn.disabled = false;
      btn.classList.remove("is-loading");
    }
  });

  document.getElementById("logoutBtn").addEventListener("click", async () => {
    const ok = await UI.confirmDialog({
      title: "Sign Out of Zytherion AI?",
      message: "You will be returned to the sign-in screen on this browser.",
      confirmLabel: "Sign Out",
    });
    if (!ok) return;
    localStorage.removeItem("token");
    localStorage.removeItem("refreshToken");
    window.location.href = "login.html";
  });

  loadProfile();
})();
