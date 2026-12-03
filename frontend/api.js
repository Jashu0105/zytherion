// Shared API client & authentication helpers for Zytherion AI
(function (global) {
  function resolveApiBase() {
    const host = window.location.hostname;
    if (!host || window.location.protocol === "file:") {
      return "http://localhost:3000";
    }
    if (host === "localhost" || host === "127.0.0.1") {
      // If opened via standalone Live Server (port 5500), point to local backend port 3000; otherwise use same origin
      return window.location.port === "5500" ? "http://localhost:3000" : "";
    }
    // Same origin if hosted alongside backend, else production backend
    return window.location.hostname.includes("vercel.app")
      ? "https://aegisai-backend-ifvc.onrender.com"
      : "";
  }

  const API_BASE = resolveApiBase();

  function getToken() {
    return localStorage.getItem("token");
  }

  function decodeJwtPayload(token) {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      return JSON.parse(atob(parts[1]));
    } catch {
      return null;
    }
  }

  let refreshPromise = null;

  async function refreshSessionToken() {
    if (refreshPromise) return refreshPromise;
    const refreshToken = localStorage.getItem("refreshToken");
    if (!refreshToken) return null;

    refreshPromise = (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken }),
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.refreshToken) {
          localStorage.setItem("refreshToken", data.refreshToken);
        }
        if (data.accessToken) {
          localStorage.setItem("token", data.accessToken);
          return data.accessToken;
        }
        return null;
      } catch {
        return null;
      } finally {
        refreshPromise = null;
      }
    })();

    return refreshPromise;
  }

  async function ensureValidToken() {
    const token = getToken();
    if (!token) return null;
    const payload = decodeJwtPayload(token);
    if (!payload?.exp) return token;
    const timeLeft = payload.exp * 1000 - Date.now();
    if (timeLeft < 120 * 1000) {
      const refreshed = await refreshSessionToken();
      return refreshed || (timeLeft > 0 ? token : null);
    }
    return token;
  }

  async function apiFetch(path, options = {}) {
    let token = await ensureValidToken();
    if (!token && options.requireAuth !== false) {
      window.location.href = "login.html";
      throw new Error("Authentication required");
    }

    const headers = {
      ...(options.body && !(options.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    };

    let res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
    });

    if (res.status === 401 && options.requireAuth !== false) {
      const refreshed = await refreshSessionToken();
      if (refreshed) {
        res = await fetch(`${API_BASE}${path}`, {
          ...options,
          headers: { ...headers, Authorization: `Bearer ${refreshed}` },
        });
      }
    }

    if (res.status === 401 && options.requireAuth !== false) {
      localStorage.removeItem("token");
      window.location.href = "login.html";
      throw new Error("Session expired");
    }

    return res;
  }

  async function apiJson(path, options = {}) {
    const res = await apiFetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  global.ZytherionAPI = {
    API_BASE,
    apiFetch,
    apiJson,
    ensureValidToken,
    getToken,
  };
})(window);
