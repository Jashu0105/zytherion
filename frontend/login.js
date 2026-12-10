(function () {
  const { API_BASE } = window.ZytherionAPI;
  if (window.ZytherionUI) window.ZytherionUI.wirePasswordToggles(document);
  const alertBox = document.getElementById("alertBox");
  const loginForm = document.getElementById("loginForm");
  const registerForm = document.getElementById("registerForm");
  const tabLoginBtn = document.getElementById("tabLoginBtn");
  const tabRegisterBtn = document.getElementById("tabRegisterBtn");

  function showAlert(msg, type) {
    alertBox.textContent = msg;
    alertBox.className = `alert-box ${type}`;
  }

  tabLoginBtn.addEventListener("click", () => {
    tabLoginBtn.classList.add("active");
    tabLoginBtn.setAttribute("aria-selected", "true");
    tabRegisterBtn.classList.remove("active");
    tabRegisterBtn.setAttribute("aria-selected", "false");
    loginForm.hidden = false;
    registerForm.hidden = true;
    alertBox.className = "alert-box";
  });

  tabRegisterBtn.addEventListener("click", () => {
    tabRegisterBtn.classList.add("active");
    tabRegisterBtn.setAttribute("aria-selected", "true");
    tabLoginBtn.classList.remove("active");
    tabLoginBtn.setAttribute("aria-selected", "false");
    registerForm.hidden = false;
    loginForm.hidden = true;
    alertBox.className = "alert-box";
  });

  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("loginSubmitBtn");
    btn.disabled = true;
    btn.textContent = "Signing in...";
    try {
      const res = await fetch(`${API_BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: document.getElementById("loginEmail").value.trim(),
          password: document.getElementById("loginPassword").value,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAlert(data.message || "Invalid credentials", "error");
        btn.disabled = false;
        btn.textContent = "Sign In to Workspace";
        return;
      }
      localStorage.setItem("token", data.accessToken);
      if (data.refreshToken) localStorage.setItem("refreshToken", data.refreshToken);
      if (data.user) localStorage.setItem("user", JSON.stringify(data.user));
      showAlert("Signed in. Loading Zytherion workspace...", "success");
      setTimeout(() => {
        window.location.href = "index.html";
      }, 400);
    } catch (err) {
      showAlert("Connection error: " + err.message, "error");
      btn.disabled = false;
      btn.textContent = "Sign In to Workspace";
    }
  });

  registerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = document.getElementById("regPassword").value;
    const confirm = document.getElementById("regConfirmPassword").value;
    if (password !== confirm) return showAlert("Passwords do not match", "error");

    const btn = document.getElementById("regSubmitBtn");
    btn.disabled = true;
    btn.textContent = "Creating account...";
    try {
      const res = await fetch(`${API_BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: document.getElementById("regName").value.trim(),
          email: document.getElementById("regEmail").value.trim(),
          password,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAlert(data.message || "Registration failed", "error");
        return;
      }
      showAlert("Account created! Sign in with your credentials.", "success");
      document.getElementById("loginEmail").value = document.getElementById("regEmail").value.trim();
      registerForm.reset();
      setTimeout(() => tabLoginBtn.click(), 900);
    } catch (err) {
      showAlert("Connection error: " + err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Create Developer Account";
    }
  });
})();
