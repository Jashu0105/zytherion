// ============================================================================
// ZYTHERION AI — COMMAND DECK CONTROLLER (UNSLOP EDITION)
// Connects to Express/Render APIs when authenticated; clearly labels demo data.
// ============================================================================
(function () {
  "use strict";

  const { apiJson, ensureValidToken } = window.ZytherionAPI;
  const UI = window.ZytherionUI;

  const WORKFLOW_PREFS_KEY = "zytherion_workflow_prefs_v1";

  const DEMO_MODELS = [
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "openai/gpt-4o-mini",
      displayName: "GPT-4o Mini (Demo Preview)",
      description: "Fast multimodal routing target. Sign in to query live provider connectivity.",
      categories: ["general", "fast", "coding"],
      capabilities: { streaming: true, tools: true, vision: true, reasoning: false },
      contextWindow: 128000,
      availabilityStatus: "available",
      isDemo: true,
    },
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "google/gemma-4-31b-it:free",
      displayName: "Google Gemma 4 31B (Demo Preview)",
      description: "262K-context open-weight model entry. Live status requires an authenticated session.",
      categories: ["general", "coding", "research"],
      capabilities: { streaming: true, tools: true, vision: true, reasoning: false },
      contextWindow: 262144,
      availabilityStatus: "available",
      isDemo: true,
    },
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "anthropic/claude-3-5-sonnet",
      displayName: "Claude 3.5 Sonnet (Demo Unconfigured)",
      description: "Shown as unconfigured in demo preview until an organization key is connected.",
      categories: ["reasoning", "coding", "research"],
      capabilities: { streaming: true, tools: true, vision: true, reasoning: true },
      contextWindow: 200000,
      availabilityStatus: "unavailable",
      isDemo: true,
    },
  ];

  const WORKFLOW_BLUEPRINTS = [
    {
      id: "wf-arch-review",
      title: "API & Security Audit",
      category: "Engineering",
      status: "Ready",
      summary: "Structured checklist for auditing API boundaries, token handling, and input validation.",
      steps: [
        "Inspect request handlers for schema validation and permission checks.",
        "Trace secret resolution to confirm zero leakage in client payloads.",
        "Record exact verified checks and unverified integration boundaries.",
      ],
      prompt: "Audit our Express API endpoints for input validation, RBAC enforcement, and credential masking without leaking secrets.",
    },
    {
      id: "wf-ui-unslop",
      title: "Frontend Craft & Contrast Audit",
      category: "Design",
      status: "Ready",
      summary: "Redline audit across 4px rhythm, contrast ratios, responsive layout, and keyboard focus.",
      steps: [
        "Verify 4px spacing scale and aligned columns across tables and navigation.",
        "Check neutral charcoal-ink surface hierarchy and restrained signal accents.",
        "Confirm mobile drawer navigation and zero horizontal overflow at 320px.",
      ],
      prompt: "Audit this interface for 4px spacing rhythm, contrast, keyboard focus states, and mobile overflow at 320px.",
    },
    {
      id: "wf-incident-triage",
      title: "Provider Fallback Triage",
      category: "Operations",
      status: "Paused",
      summary: "Diagnostic template for tracing latency spikes and fallback routing across providers.",
      steps: [
        "Inspect usage summary for error and fallback counts.",
        "Check provider connection status without exposing stored secrets.",
        "Document root cause and verify recovery on targeted requests.",
      ],
      prompt: "Diagnose recent provider fallback events using measured latency and status logs without exposing credentials.",
    },
    {
      id: "wf-release-gate",
      title: "Pre-Release Verification Gate",
      category: "Quality",
      status: "Ready",
      summary: "Checklist enforcing test execution, CSP verification, and diff scoping before shipping.",
      steps: [
        "Run end-to-end assertions and syntax checks on changed files.",
        "Confirm zero inline scripts or unapproved dependency additions.",
        "Record exact pass counts and unverified boundaries.",
      ],
      prompt: "Verify pre-release readiness: run project tests, check CSP headers, and summarize exact evidence.",
    },
  ];

  const DEMO_PROJECTS = [
    {
      id: "demo-proj-core",
      name: "Core Platform Governance",
      experienceMode: "business",
      description: "Sample business project illustrating scoped instructions and knowledge notes.",
      isDemo: true,
    },
    {
      id: "demo-proj-ui",
      name: "Interface Design System",
      experienceMode: "personal",
      description: "Sample personal design-system project preview prior to workspace login.",
      isDemo: true,
    },
  ];

  const DEMO_ACTIVITY = [
    {
      id: "demo-act-1",
      kind: "conversation",
      title: "Sample: Multi-provider latency comparison",
      detail: "Demo conversation entry · Sign in to view real history",
      timestamp: null,
      isDemo: true,
    },
    {
      id: "demo-act-2",
      kind: "audit",
      title: "Sample: Organization policy snapshot",
      detail: "Demo audit placeholder · Real logs load for admins after login",
      timestamp: null,
      isDemo: true,
    },
  ];

  const DEMO_SERIES = [
    { label: "D-9", requests: 14, latencyMs: 640 },
    { label: "D-8", requests: 18, latencyMs: 610 },
    { label: "D-7", requests: 12, latencyMs: 680 },
    { label: "D-6", requests: 21, latencyMs: 590 },
    { label: "D-5", requests: 16, latencyMs: 620 },
    { label: "D-4", requests: 24, latencyMs: 560 },
    { label: "D-3", requests: 19, latencyMs: 605 },
    { label: "D-2", requests: 28, latencyMs: 540 },
    { label: "D-1", requests: 22, latencyMs: 585 },
    { label: "Today", requests: 26, latencyMs: 550 },
  ];

  const VALID_VIEWS = new Set(["overview", "models", "public-apis", "workflows", "projects", "activity", "settings"]);

  const state = {
    activeView: "overview",
    authenticated: false,
    loading: true,
    searchQuery: "",
    modelFilter: "all",
    modelSort: "default",
    activityFilter: "all",
    selectedModelKey: null,
    selectedWorkflowId: WORKFLOW_BLUEPRINTS[0].id,
    workflowPrefs: loadWorkflowPrefs(),
    publicApis: {
      loaded: false,
      loading: false,
      error: null,
      source: "https://github.com/public-apis/public-apis",
      totalEntries: 0,
      filteredCount: 0,
      categories: [],
      entries: [],
      category: "all",
      auth: "all",
      cors: "all",
      selectedUrl: null,
    },
    health: null,
    user: null,
    orgData: null,
    usageSummary: null,
    models: [],
    projects: [],
    conversations: [],
    auditLogs: [],
    notifications: [],
    experienceMode: localStorage.getItem("zytherion_exp_mode") || "personal",
    theme: localStorage.getItem("theme") || "dark",
  };

  function loadWorkflowPrefs() {
    try {
      const raw = localStorage.getItem(WORKFLOW_PREFS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveWorkflowPrefs() {
    try {
      localStorage.setItem(WORKFLOW_PREFS_KEY, JSON.stringify(state.workflowPrefs));
    } catch {
      // Ignore storage quota errors
    }
  }

  function initIcons() {
    const iconMap = {
      overview: "overview",
      models: "cpu",
      "public-apis": "plug",
      workflows: "layers",
      projects: "folder",
      activity: "activity",
      settings: "settings",
    };
    document.querySelectorAll("[data-dash-icon]").forEach((el) => {
      const key = iconMap[el.dataset.dashIcon] || "overview";
      el.innerHTML = UI.iconSvg(key, 16);
    });

    const singleMap = [
      ["openSidebarIcon", "menu", 16],
      ["closeSidebarIcon", "close", 16],
      ["dashSearchIcon", "search", 15],
      ["clearSearchIcon", "close", 14],
      ["dashNotifIcon", "bell", 16],
    ];
    for (const [id, name, size] of singleMap) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = UI.iconSvg(name, size);
    }
    UI.wireSearchFields(document);
  }

  function openSidebar() {
    document.getElementById("dashSidebar")?.classList.add("open");
    document.getElementById("dashBackdrop")?.classList.add("open");
    document.getElementById("openDashSidebarBtn")?.setAttribute("aria-expanded", "true");
  }

  function closeSidebar() {
    document.getElementById("dashSidebar")?.classList.remove("open");
    document.getElementById("dashBackdrop")?.classList.remove("open");
    document.getElementById("openDashSidebarBtn")?.setAttribute("aria-expanded", "false");
  }

  function closePopovers() {
    const notif = document.getElementById("dashNotifPanel");
    const menu = document.getElementById("dashProfileMenu");
    if (notif) notif.hidden = true;
    if (menu) menu.hidden = true;
    document.getElementById("dashNotifBtn")?.setAttribute("aria-expanded", "false");
    document.getElementById("dashProfileBtn")?.setAttribute("aria-expanded", "false");
  }

  function switchView(viewName, updateHash = true) {
    const next = VALID_VIEWS.has(viewName) ? viewName : "overview";
    state.activeView = next;

    document.querySelectorAll("#dashNav .dash-nav-item").forEach((btn) => {
      const isActive = btn.dataset.view === next;
      btn.classList.toggle("active", isActive);
      if (isActive) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });

    document.querySelectorAll(".dash-view").forEach((section) => {
      const isActive = section.id === `view-${next}`;
      section.classList.toggle("active", isActive);
      section.hidden = !isActive;
    });

    const labelMap = {
      overview: "Overview",
      models: "AI Models",
      "public-apis": "Public APIs",
      workflows: "Workflows",
      projects: "Projects",
      activity: "Activity",
      settings: "Settings",
    };
    const crumb = document.getElementById("activeViewBreadcrumb");
    if (crumb) crumb.textContent = labelMap[next] || "Overview";

    if (updateHash && window.location.hash !== `#${next}`) {
      history.replaceState(null, "", `#${next}`);
    }
    closeSidebar();
  }

  function applyThemeChoice(theme) {
    const next = theme === "light" ? "light" : "dark";
    state.theme = next;
    localStorage.setItem("theme", next);
    document.documentElement.setAttribute("data-theme", next);
    document.getElementById("themeDarkBtn")?.classList.toggle("active", next === "dark");
    document.getElementById("themeLightBtn")?.classList.toggle("active", next === "light");
  }

  function applyExperienceChoice(mode) {
    const next = mode === "business" ? "business" : "personal";
    state.experienceMode = next;
    localStorage.setItem("zytherion_exp_mode", next);
    document.getElementById("expPersonalDashBtn")?.classList.toggle("active", next === "personal");
    document.getElementById("expBusinessDashBtn")?.classList.toggle("active", next === "business");
  }

  function buildNotifications() {
    const items = [];
    if (state.health?.status === "ok") {
      items.push({
        id: "health-ok",
        title: "Backend health check passed",
        detail: `${state.health.organization || "Zytherion Technologies"} API responded normally.`,
        unread: false,
      });
    } else {
      items.push({
        id: "health-unreachable",
        title: "Backend health unreachable",
        detail: "Live API checks failed or offline mode is active.",
        unread: true,
      });
    }

    if (!state.authenticated) {
      items.push({
        id: "demo-mode",
        title: "Demo preview active",
        detail: "Sign in to load live model registry status, usage telemetry, and projects.",
        unread: true,
      });
    } else {
      const availCount = state.models.filter((m) => m.availabilityStatus === "available").length;
      items.push({
        id: "live-models",
        title: `${availCount} live model${availCount === 1 ? "" : "s"} available`,
        detail: "Synced with organization provider registry.",
        unread: false,
      });
    }
    state.notifications = items;
    renderNotifications();
  }

  function renderNotifications() {
    const list = document.getElementById("dashNotifList");
    const countBadge = document.getElementById("dashNotifCount");
    const unread = state.notifications.filter((n) => n.unread).length;
    if (countBadge) {
      countBadge.textContent = String(unread);
      countBadge.hidden = unread === 0;
    }
    if (!list) return;
    if (!state.notifications.length) {
      list.innerHTML = `<div class="dash-notif-item">No notifications</div>`;
      return;
    }
    list.innerHTML = state.notifications
      .map(
        (n) => `
      <div class="dash-notif-item ${n.unread ? "unread" : ""}">
        <div class="dash-notif-item-title">${UI.escapeHtml(n.title)}</div>
        <div>${UI.escapeHtml(n.detail)}</div>
      </div>`
      )
      .join("");
  }

  async function loadDashboardData() {
    state.loading = true;
    renderAll();

    try {
      state.health = await apiJson("/api/health", { requireAuth: false });
    } catch {
      state.health = null;
    }

    const token = await ensureValidToken();
    if (token) {
      try {
        const [profileRes, orgRes, modelRes, usageRes, convRes, auditRes] = await Promise.all([
          apiJson("/api/user/profile"),
          apiJson("/api/org"),
          apiJson("/api/models"),
          apiJson("/api/usage/summary?days=30"),
          apiJson("/api/conversations?limit=15"),
          apiJson("/api/org/audit-logs").catch(() => ({ logs: [] })),
        ]);
        state.authenticated = true;
        state.user = profileRes.user || null;
        state.orgData = orgRes || null;
        state.models = modelRes.models || [];
        state.usageSummary = usageRes || null;
        state.projects = orgRes.projects || [];
        state.conversations = convRes.conversations || [];
        state.auditLogs = auditRes.logs || [];
      } catch (err) {
        state.authenticated = false;
        UI.toast(err.message || "Unable to load live workspace data; showing demo preview.", { type: "error" });
        applyDemoFallback();
      }
    } else {
      state.authenticated = false;
      applyDemoFallback();
    }

    if (!state.selectedModelKey && state.models.length) {
      state.selectedModelKey = modelKey(state.models[0]);
    }
    await loadPublicApis(true);
    state.loading = false;
    buildNotifications();
    renderAll();
  }

  let cachedStaticPublicApis = null;

  function filterStaticPublicApis(catalog, { query, category, auth, cors, limit = 36 }) {
    const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
    const cats = Array.isArray(catalog?.categories) ? catalog.categories : [];
    const counts = new Map();
    for (const item of entries) {
      counts.set(item.category, (counts.get(item.category) || 0) + 1);
    }
    const cleanQ = String(query || "").trim().toLowerCase();
    const cleanCat = String(category || "all").trim().toLowerCase();
    const cleanAuth = String(auth || "all").trim().toLowerCase();
    const cleanCors = String(cors || "all").trim().toLowerCase();

    const filtered = entries.filter((entry) => {
      if (cleanCat !== "all" && entry.category.toLowerCase() !== cleanCat) return false;
      if (cleanAuth === "none" && entry.auth.toLowerCase() !== "none") return false;
      if (cleanAuth !== "all" && cleanAuth !== "none" && entry.auth.toLowerCase() !== cleanAuth) return false;
      if (cleanCors === "yes" && entry.cors !== "Yes") return false;
      if (cleanQ) {
        const hay = `${entry.name} ${entry.description} ${entry.category} ${entry.auth}`.toLowerCase();
        if (!hay.includes(cleanQ)) return false;
      }
      return true;
    });

    return {
      source: catalog.source || "https://github.com/public-apis/public-apis",
      totalEntries: entries.length,
      filteredCount: filtered.length,
      categories: cats.map((name) => ({ name, count: counts.get(name) || 0 })),
      entries: filtered.slice(0, limit),
    };
  }

  async function loadPublicApis(force = false) {
    const pub = state.publicApis;
    if (pub.loading && !force) return;
    pub.loading = true;
    pub.error = null;
    try {
      const qs = new URLSearchParams({
        q: state.searchQuery.trim(),
        category: pub.category,
        auth: pub.auth,
        cors: pub.cors,
        limit: "36",
      });
      let res;
      try {
        res = await apiJson(`/api/public-apis?${qs.toString()}`, { requireAuth: false });
      } catch {
        if (!cachedStaticPublicApis) {
          const staticRes = await fetch("catalog/public-apis.json");
          if (!staticRes.ok) throw new Error("Failed to load Public APIs catalog.");
          cachedStaticPublicApis = await staticRes.json();
        }
        res = filterStaticPublicApis(cachedStaticPublicApis, {
          query: state.searchQuery,
          category: pub.category,
          auth: pub.auth,
          cors: pub.cors,
          limit: 36,
        });
      }
      pub.loaded = true;
      pub.source = res.source || pub.source;
      pub.totalEntries = Number(res.totalEntries) || 0;
      pub.filteredCount = Number(res.filteredCount) || 0;
      pub.categories = Array.isArray(res.categories) ? res.categories : [];
      pub.entries = Array.isArray(res.entries) ? res.entries : [];
      if (!pub.selectedUrl || !pub.entries.some((e) => e.url === pub.selectedUrl)) {
        pub.selectedUrl = pub.entries[0]?.url || null;
      }
      populatePublicApiCategoryOptions();
    } catch (err) {
      pub.error = err.message || "Public APIs catalog endpoint unavailable.";
    } finally {
      pub.loading = false;
      renderHeaderAndBanner();
      renderPublicApis();
    }
  }

  function populatePublicApiCategoryOptions() {
    const select = document.getElementById("publicApiCategorySelect");
    if (!select) return;
    const prev = state.publicApis.category;
    const opts = [
      `<option value="all">All categories (${state.publicApis.totalEntries})</option>`,
      ...state.publicApis.categories.map(
        (c) => `<option value="${UI.escapeHtml(c.name)}">${UI.escapeHtml(c.name)} (${c.count})</option>`
      ),
    ];
    select.innerHTML = opts.join("");
    select.value = prev;
  }

  function applyDemoFallback() {
    state.user = null;
    state.orgData = null;
    state.usageSummary = null;
    state.models = DEMO_MODELS.slice();
    state.projects = DEMO_PROJECTS.slice();
    state.conversations = [];
    state.auditLogs = [];
  }

  function modelKey(model) {
    return `${model.providerKey || "demo"}::${model.modelIdentifier}`;
  }

  function matchesSearch(text) {
    const q = state.searchQuery.trim().toLowerCase();
    if (!q) return true;
    return String(text || "").toLowerCase().includes(q);
  }

  function formatContextLabel(ctx) {
    if (!ctx) return "Standard";
    const k = Math.round(Number(ctx) / 1000);
    return `${k.toLocaleString()}K`;
  }

  function getFilteredModels() {
    const filtered = state.models.filter((m) => {
      const status = m.isDemo && m.availabilityStatus !== "unavailable" ? "demo" : m.availabilityStatus;
      const matchesFilter =
        state.modelFilter === "all"
          ? true
          : state.modelFilter === "demo"
          ? Boolean(m.isDemo)
          : status === state.modelFilter;
      const matchesQuery = matchesSearch(`${m.displayName} ${m.providerName} ${m.modelIdentifier} ${m.description}`);
      return matchesFilter && matchesQuery;
    });

    if (state.modelSort === "context") {
      return filtered.slice().sort((a, b) => (Number(b.contextWindow) || 0) - (Number(a.contextWindow) || 0));
    }
    if (state.modelSort === "name") {
      return filtered.slice().sort((a, b) => String(a.displayName || "").localeCompare(String(b.displayName || "")));
    }
    return filtered;
  }

  function getFilteredWorkflows() {
    return WORKFLOW_BLUEPRINTS.map((wf) => ({
      ...wf,
      effectiveStatus: state.workflowPrefs[wf.id] || wf.status,
    })).filter((wf) => matchesSearch(`${wf.title} ${wf.category} ${wf.summary} ${wf.effectiveStatus}`));
  }

  function getFilteredProjects() {
    return state.projects.filter((p) => {
      const mode = p.experienceMode || "personal";
      const modeMatches = mode === "shared" || mode === state.experienceMode;
      return modeMatches && matchesSearch(`${p.name} ${p.description} ${p.experienceMode}`);
    });
  }

  function getActivityEntries() {
    if (!state.authenticated) {
      return DEMO_ACTIVITY.filter((item) => {
        const typeOk = state.activityFilter === "all" || item.kind === state.activityFilter;
        return typeOk && matchesSearch(`${item.title} ${item.detail}`);
      });
    }

    const convItems = state.conversations.map((c) => ({
      id: c.id,
      kind: "conversation",
      title: c.title || "Untitled conversation",
      detail: `${c.experienceMode || "personal"} · ${c.pinned ? "Pinned" : "Thread"}`,
      timestamp: c.updatedAt || c.createdAt || null,
      href: `index.html?convId=${encodeURIComponent(c.id)}`,
      isDemo: false,
    }));

    const auditItems = state.auditLogs.map((l, idx) => ({
      id: l._id || `audit-${idx}`,
      kind: "audit",
      title: l.summary || l.action || "Audit event",
      detail: `${l.action || "event"} · ${l.actorEmail || "system"}`,
      timestamp: l.createdAt || null,
      isDemo: false,
    }));

    return [...convItems, ...auditItems]
      .sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime())
      .filter((item) => {
        const typeOk = state.activityFilter === "all" || item.kind === state.activityFilter;
        return typeOk && matchesSearch(`${item.title} ${item.detail}`);
      });
  }

  function renderHeaderAndBanner() {
    const dot = document.getElementById("sidebarStatusDot");
    const statusText = document.getElementById("sidebarStatusText");
    const statusMeta = document.getElementById("sidebarStatusMeta");
    const healthOk = state.health?.status === "ok";

    if (dot) dot.className = `dash-status-dot ${healthOk ? "online" : "offline"}`;
    if (statusText) statusText.textContent = healthOk ? "API online" : "API offline";
    if (statusMeta) {
      statusMeta.textContent = state.authenticated
        ? "live · authenticated"
        : healthOk
        ? "demo · guest preview"
        : "offline · no connection";
    }

    const navModels = document.getElementById("navModelsCount");
    const navPublicApis = document.getElementById("navPublicApisCount");
    const navWorkflows = document.getElementById("navWorkflowsCount");
    const navProjects = document.getElementById("navProjectsCount");
    const navActivity = document.getElementById("navActivityCount");
    if (navModels) navModels.textContent = String(state.models.length);
    if (navPublicApis) {
      navPublicApis.textContent = state.publicApis.totalEntries ? String(state.publicApis.totalEntries) : "--";
    }
    if (navWorkflows) navWorkflows.textContent = String(WORKFLOW_BLUEPRINTS.length);
    if (navProjects) navProjects.textContent = String(getFilteredProjects().length);
    if (navActivity) navActivity.textContent = String(getActivityEntries().length);

    const avatar = document.getElementById("dashUserAvatar");
    const userName = document.getElementById("dashUserName");
    const userRole = document.getElementById("dashUserRole");
    const summary = document.getElementById("dashProfileSummary");
    const signInLink = document.getElementById("profileSignInLink");
    const logoutBtn = document.getElementById("dashLogoutBtn");
    const bannerBadge = document.getElementById("dashDataModeBadge");
    const bannerText = document.getElementById("dashDataModeText");
    const bannerSignIn = document.getElementById("dashBannerSignIn");

    if (state.authenticated && state.user) {
      const display = state.user.name || state.user.email || "User";
      if (avatar) avatar.textContent = display.trim().charAt(0).toUpperCase() || "Z";
      if (userName) userName.textContent = display;
      if (userRole) userRole.textContent = `${state.orgData?.membership?.role || "member"} · live`;
      if (summary) summary.textContent = `${state.user.email} · ${state.orgData?.organization?.name || "Zytherion Technologies"}`;
      if (signInLink) signInLink.hidden = true;
      if (logoutBtn) logoutBtn.hidden = false;
      if (bannerBadge) {
        bannerBadge.className = "z-badge available";
        bannerBadge.textContent = "Live Workspace";
      }
      if (bannerText) {
        bannerText.textContent = "Models, usage telemetry, and projects reflect live API responses. Workflow blueprints remain local templates.";
      }
      if (bannerSignIn) bannerSignIn.hidden = true;
    } else {
      if (avatar) avatar.textContent = "G";
      if (userName) userName.textContent = "Guest Preview";
      if (userRole) userRole.textContent = "Demo data";
      if (summary) summary.textContent = "Sign in to load live model availability and usage telemetry.";
      if (signInLink) signInLink.hidden = false;
      if (logoutBtn) logoutBtn.hidden = true;
      if (bannerBadge) {
        bannerBadge.className = "z-badge warning";
        bannerBadge.textContent = "Demo Data";
      }
      if (bannerText) {
        bannerText.textContent = healthOk
          ? "API health check passed, but no session is active. Metrics and registry samples are Demo Data."
          : "Backend API unreachable. Showing offline Demo Data placeholders without live connectivity.";
      }
      if (bannerSignIn) bannerSignIn.hidden = false;
    }

    const q = state.searchQuery.trim();
    const searchBanner = document.getElementById("dashSearchBanner");
    const searchSummary = document.getElementById("dashSearchSummary");
    if (searchBanner && searchSummary) {
      if (q) {
        const mCount = getFilteredModels().length;
        const wCount = getFilteredWorkflows().length;
        const pCount = getFilteredProjects().length;
        const aCount = getActivityEntries().length;
        searchBanner.hidden = false;
        searchSummary.textContent = `Filter "${q}": ${mCount} model${mCount === 1 ? "" : "s"}, ${wCount} workflow${wCount === 1 ? "" : "s"}, ${pCount} project${pCount === 1 ? "" : "s"}, ${aCount} activity item${aCount === 1 ? "" : "s"}`;
      } else {
        searchBanner.hidden = true;
      }
    }
  }

  function buildDailyTelemetrySeries() {
    if (!state.authenticated || !state.usageSummary) {
      return { isLive: false, points: DEMO_SERIES };
    }
    const recs = state.usageSummary.recentRecords || [];
    if (!recs.length) {
      return {
        isLive: true,
        points: [
          { label: "D-4", requests: 0, latencyMs: 0 },
          { label: "D-3", requests: 0, latencyMs: 0 },
          { label: "D-2", requests: 0, latencyMs: 0 },
          { label: "D-1", requests: 0, latencyMs: 0 },
          { label: "Today", requests: 0, latencyMs: 0 },
        ],
      };
    }

    const byDay = new Map();
    for (const r of recs) {
      const iso = r.createdAt ? String(r.createdAt).slice(0, 10) : "Current";
      const prev = byDay.get(iso) || { label: iso.slice(5), requests: 0, latencySum: 0 };
      prev.requests += 1;
      prev.latencySum += Number(r.latencyMs) || 0;
      byDay.set(iso, prev);
    }

    const sortedKeys = Array.from(byDay.keys()).sort().slice(-10);
    const points = sortedKeys.map((k) => {
      const entry = byDay.get(k);
      return {
        label: entry.label,
        requests: entry.requests,
        latencyMs: entry.requests ? Math.round(entry.latencySum / entry.requests) : 0,
      };
    });
    return { isLive: true, points };
  }

  function smoothPath(pts) {
    if (!pts.length) return "";
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const cx = ((p0.x + p1.x) / 2).toFixed(1);
      d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }

  function renderTelemetryChart() {
    const container = document.getElementById("overviewChartContainer");
    const badge = document.getElementById("telemetrySeriesBadge");
    const sub = document.getElementById("telemetryChartSub");
    if (!container) return;

    const { isLive, points } = buildDailyTelemetrySeries();
    if (badge) {
      badge.className = `z-badge ${isLive ? "available" : "warning"}`;
      badge.textContent = isLive ? "Live · 30d window" : "Sample baseline";
    }
    if (sub) {
      sub.textContent = isLive
        ? "Aggregated from organization usage records"
        : "Sample reference curve · sign in for measured requests";
    }

    const w = 640;
    const h = 196;
    const padL = 36;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const maxReq = Math.max(10, ...points.map((p) => p.requests));
    const maxLat = Math.max(400, ...points.map((p) => p.latencyMs));

    const reqCoords = points.map((p, idx) => ({
      x: padL + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW),
      y: padT + plotH - (p.requests / maxReq) * plotH,
      ...p,
    }));

    const latCoords = points.map((p, idx) => ({
      x: padL + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW),
      y: padT + plotH - (p.latencyMs / maxLat) * (plotH * 0.75),
    }));

    const lineD = smoothPath(reqCoords);
    const latD = smoothPath(latCoords);
    const areaD = reqCoords.length
      ? `${lineD} L ${reqCoords[reqCoords.length - 1].x.toFixed(1)} ${padT + plotH} L ${reqCoords[0].x.toFixed(1)} ${padT + plotH} Z`
      : "";

    const gridLines = [0, 0.33, 0.66, 1].map((ratio) => {
      const y = (padT + plotH * ratio).toFixed(1);
      const val = Math.round(maxReq * (1 - ratio));
      return `<line class="dash-chart-gridline" x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}"></line>
              <text class="dash-chart-axis-text" x="0" y="${Number(y) + 3}">${val}</text>`;
    }).join("");

    const labelStep = points.length > 6 ? 2 : 1;
    const xLabels = reqCoords
      .filter((_, idx) => idx % labelStep === 0 || idx === reqCoords.length - 1)
      .map(
        (pt) =>
          `<text class="dash-chart-axis-text" x="${pt.x.toFixed(1)}" y="${h - 6}" text-anchor="middle">${UI.escapeHtml(
            pt.label
          )}</text>`
      )
      .join("");

    const dots = reqCoords
      .map(
        (pt) =>
          `<circle class="dash-chart-dot" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3"><title>${UI.escapeHtml(
            `${pt.label}: ${pt.requests} requests, ${pt.latencyMs} ms avg latency`
          )}</title></circle>`
      )
      .join("");

    container.innerHTML = `
      <svg class="dash-chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Request volume and latency trend chart">
        <defs>
          <linearGradient id="zytherionAreaFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#37D5F2" stop-opacity="0.18"></stop>
            <stop offset="100%" stop-color="#37D5F2" stop-opacity="0"></stop>
          </linearGradient>
        </defs>
        ${gridLines}
        <path d="${areaD}" fill="url(#zytherionAreaFill)"></path>
        <path class="dash-chart-baseline" d="${latD}"></path>
        <path class="dash-chart-line" d="${lineD}"></path>
        ${dots}
        ${xLabels}
      </svg>
      <div class="dash-chart-legend">
        <div class="dash-legend-items">
          <span class="dash-legend-item"><span class="dash-legend-swatch"></span>Requests</span>
          <span class="dash-legend-item"><span class="dash-legend-swatch baseline"></span>Latency profile (peak ${maxLat} ms)</span>
        </div>
        <span>${isLive ? "Provider-measured telemetry" : "Sample curve"}</span>
      </div>`;
  }

  function renderOverview() {
    const welcome = document.getElementById("overviewWelcomeText");
    if (welcome) {
      const orgName = state.orgData?.organization?.name || "Zytherion Technologies";
      welcome.textContent = state.authenticated && state.user
        ? `${orgName} · ${state.experienceMode} context · ${state.user.email}`
        : `${orgName} · Preview mode · Sign in for live organization metrics`;
    }

    const statsGrid = document.getElementById("overviewStatsGrid");
    if (statsGrid) {
      if (state.loading) {
        statsGrid.innerHTML = `<div class="dash-kpi-cell"><div class="z-skeleton"></div></div>`.repeat(3);
      } else if (state.authenticated && state.usageSummary) {
        const totals = state.usageSummary.totals || {};
        const measured = totals.measuredUsage || {};
        const availModels = state.models.filter((m) => m.availabilityStatus === "available").length;
        statsGrid.innerHTML = `
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Requests (30d)</div>
            <div class="dash-kpi-value">${(totals.requests ?? 0).toLocaleString()}</div>
            <div class="dash-kpi-note">${totals.successfulRequests ?? 0} ok · ${totals.errorRequests ?? 0} errors</div>
          </div>
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Measured tokens</div>
            <div class="dash-kpi-value">${(measured.totalTokens ?? 0).toLocaleString()}</div>
            <div class="dash-kpi-note">${(measured.inputTokens ?? 0).toLocaleString()} in / ${(measured.outputTokens ?? 0).toLocaleString()} out</div>
          </div>
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Average latency</div>
            <div class="dash-kpi-value">${totals.avgLatencyMs ?? 0} ms</div>
            <div class="dash-kpi-note">${availModels} live model${availModels === 1 ? "" : "s"} active</div>
          </div>`;
      } else {
        statsGrid.innerHTML = `
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Sample requests</div>
            <div class="dash-kpi-value">142</div>
            <div class="dash-kpi-note">Demo baseline · 30d reference</div>
          </div>
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Sample tokens</div>
            <div class="dash-kpi-value">84,210</div>
            <div class="dash-kpi-note">Not live usage telemetry</div>
          </div>
          <div class="dash-kpi-cell">
            <div class="dash-kpi-label">Sample latency</div>
            <div class="dash-kpi-value">610 ms</div>
            <div class="dash-kpi-note">${DEMO_MODELS.length} catalog entries shown</div>
          </div>`;
      }
    }

    renderTelemetryChart();

    const healthBadge = document.getElementById("overviewHealthBadge");
    const sysList = document.getElementById("overviewSystemStatus");
    const healthOk = state.health?.status === "ok";
    if (healthBadge) {
      healthBadge.className = `z-badge ${healthOk ? "available" : "unavailable"}`;
      healthBadge.textContent = healthOk ? "API Healthy" : "Offline";
    }
    if (sysList) {
      const dbMode = state.health?.database?.mode || "unverified";
      const availModels = state.models.filter((m) => m.availabilityStatus === "available").length;
      sysList.innerHTML = `
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title"><span class="dash-inline-dot ${healthOk ? "ok" : "err"}"></span>Express API Gateway</div>
            <div class="dash-list-sub">/api/health status</div>
          </div>
          <div class="dash-list-meta">${healthOk ? "200 OK" : "offline"}</div>
        </div>
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title"><span class="dash-inline-dot ${healthOk ? "ok" : "err"}"></span>Database Layer</div>
            <div class="dash-list-sub">Configured persistence</div>
          </div>
          <div class="dash-list-meta">${healthOk ? UI.escapeHtml(dbMode) : "unknown"}</div>
        </div>
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title"><span class="dash-inline-dot ${state.authenticated ? (availModels > 0 ? "ok" : "warn") : "warn"}"></span>Model Registry</div>
            <div class="dash-list-sub">${state.authenticated ? "Live provider sync" : "Guest catalog sample"}</div>
          </div>
          <div class="dash-list-meta">${state.authenticated ? `${availModels} live` : "demo"}</div>
        </div>
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title"><span class="dash-inline-dot ok"></span>Active Context</div>
            <div class="dash-list-sub">Workspace project filter</div>
          </div>
          <div class="dash-list-meta">${UI.escapeHtml(state.experienceMode)}</div>
        </div>`;
    }

    const projBox = document.getElementById("overviewProjectsList");
    if (projBox) {
      const list = getFilteredProjects().slice(0, 4);
      if (!list.length) {
        projBox.innerHTML = `<div class="z-empty"><div class="z-empty-title">No ${UI.escapeHtml(state.experienceMode)} projects</div><div>Switch experience mode in Settings or create a project in Workspace.</div></div>`;
      } else {
        projBox.innerHTML = list
          .map(
            (p) => `
          <div class="dash-list-row">
            <div class="dash-list-main">
              <div class="dash-list-title">${UI.highlightHtml(p.name, state.searchQuery)}</div>
              <div class="dash-list-sub">${UI.escapeHtml(p.description || "No description")}</div>
            </div>
            <div class="dash-list-meta">
              <span class="z-badge ${p.isDemo ? "warning" : "neutral"}">${p.isDemo ? "Demo" : UI.escapeHtml(p.experienceMode || "personal")}</span>
            </div>
          </div>`
          )
          .join("");
      }
    }

    const actBox = document.getElementById("overviewActivityList");
    if (actBox) {
      const items = getActivityEntries().slice(0, 4);
      if (!items.length) {
        actBox.innerHTML = `<div class="z-empty"><div class="z-empty-title">No recent activity</div><div>Start a conversation in the Workspace to record activity.</div></div>`;
      } else {
        actBox.innerHTML = items
          .map(
            (item) => `
          <div class="dash-list-row">
            <div class="dash-list-main">
              <div class="dash-list-title">${UI.highlightHtml(item.title, state.searchQuery)}</div>
              <div class="dash-list-sub">${UI.highlightHtml(item.detail, state.searchQuery)}</div>
            </div>
            <div class="dash-list-meta">
              <span class="z-badge ${item.isDemo ? "warning" : "neutral"}">${item.isDemo ? "Demo" : UI.escapeHtml(item.kind)}</span>
            </div>
          </div>`
          )
          .join("");
      }
    }
  }

  function renderModels() {
    const grid = document.getElementById("modelsGrid");
    const detail = document.getElementById("modelDetailPanel");
    if (!grid || !detail) return;

    const list = getFilteredModels();
    if (!list.length) {
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No models match current filter</div><div>Adjust your search query or status tab.</div></div>`;
    } else {
      const header = `
        <div class="dash-table-head" aria-hidden="true">
          <span>Model</span>
          <span>Provider</span>
          <span style="text-align:right;">Context</span>
          <span style="text-align:right;">State</span>
        </div>`;

      const rows = list
        .map((m) => {
          const key = modelKey(m);
          const isSelected = state.selectedModelKey === key;
          const dotCls = m.availabilityStatus === "available" ? "ok" : m.availabilityStatus === "unavailable" ? "err" : "warn";
          const stateText = m.isDemo
            ? m.availabilityStatus === "unavailable"
              ? "demo off"
              : "demo"
            : m.availabilityStatus || "unknown";
          return `
          <button type="button" class="dash-table-row ${isSelected ? "selected" : ""}" data-model-key="${UI.escapeHtml(key)}" role="option" aria-selected="${isSelected ? "true" : "false"}">
            <div class="dash-list-main">
              <span class="dash-row-name">${UI.highlightHtml(m.displayName, state.searchQuery)}</span>
              <span class="dash-row-id">${UI.highlightHtml(m.modelIdentifier, state.searchQuery)}</span>
            </div>
            <span class="dash-row-cell">${UI.escapeHtml(m.providerName || m.providerKey || "Registry")}</span>
            <span class="dash-row-cell mono">${formatContextLabel(m.contextWindow)}</span>
            <span class="dash-row-state"><span class="dash-inline-dot ${dotCls}"></span>${UI.escapeHtml(stateText)}</span>
          </button>`;
        })
        .join("");

      grid.innerHTML = header + rows;
      grid.querySelectorAll("[data-model-key]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedModelKey = btn.dataset.modelKey;
          renderModels();
        });
      });
    }

    const active = list.find((m) => modelKey(m) === state.selectedModelKey) || state.models.find((m) => modelKey(m) === state.selectedModelKey) || list[0];
    if (!active) {
      detail.innerHTML = `<div class="z-empty"><div class="z-empty-title">No model selected</div><div>Select a model row when available.</div></div>`;
      return;
    }

    const caps = Object.entries(active.capabilities || {})
      .filter(([, enabled]) => Boolean(enabled))
      .map(([cap]) => `<span class="dash-tag">${UI.escapeHtml(cap)}</span>`)
      .join("");

    detail.innerHTML = `
      <div class="dash-card-head">
        <h2 class="dash-panel-title">${UI.escapeHtml(active.displayName)}</h2>
        <span class="z-badge ${active.isDemo ? "warning" : active.availabilityStatus === "available" ? "available" : "unavailable"}">${
      active.isDemo ? "Demo Data" : "Live Registry"
    }</span>
      </div>
      <p class="dash-card-desc">${UI.escapeHtml(active.description || "Configured model entry.")}</p>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Identifier &amp; Connectivity</div>
        <div class="dash-row-id">${UI.escapeHtml(active.modelIdentifier)}</div>
        <div class="dash-card-desc">${
      active.isDemo
        ? "Static preview entry (not connected to a live provider)"
        : `Status: ${UI.escapeHtml(active.availabilityStatus || "unknown")} · Context: ${formatContextLabel(active.contextWindow)}`
    }</div>
      </div>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Capabilities</div>
        <div class="dash-tag-row">${caps || `<span class="dash-tag">text</span>`}</div>
      </div>
      <div class="dash-detail-section">
        <a href="${active.isDemo ? "login.html" : "index.html"}" class="z-btn z-btn-sm z-btn-primary">${
      active.isDemo ? "Sign In for Live Models" : "Use in Chat Workspace"
    }</a>
      </div>`;
  }

  function renderWorkflows() {
    const grid = document.getElementById("workflowsGrid");
    const detail = document.getElementById("workflowDetailPanel");
    if (!grid || !detail) return;

    const list = getFilteredWorkflows();
    if (!list.length) {
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No workflows match filter</div><div>Clear the search bar to view all workflow blueprints.</div></div>`;
    } else {
      const header = `
        <div class="dash-table-head dash-wf-head" aria-hidden="true">
          <span>Blueprint</span>
          <span>Domain</span>
          <span style="text-align:right;">Steps</span>
          <span style="text-align:right;">State</span>
        </div>`;

      const rows = list
        .map((wf) => {
          const isSelected = state.selectedWorkflowId === wf.id;
          const dotCls = wf.effectiveStatus === "Ready" ? "ok" : "warn";
          return `
          <button type="button" class="dash-table-row dash-wf-row ${isSelected ? "selected" : ""}" data-workflow-id="${UI.escapeHtml(wf.id)}" role="option" aria-selected="${isSelected ? "true" : "false"}">
            <div class="dash-list-main">
              <span class="dash-row-name">${UI.highlightHtml(wf.title, state.searchQuery)}</span>
              <span class="dash-row-id">local demo · ${UI.highlightHtml(wf.summary, state.searchQuery)}</span>
            </div>
            <span class="dash-row-cell">${UI.escapeHtml(wf.category)}</span>
            <span class="dash-row-cell mono">${wf.steps.length}</span>
            <span class="dash-row-state"><span class="dash-inline-dot ${dotCls}"></span>${UI.escapeHtml(wf.effectiveStatus)}</span>
          </button>`;
        })
        .join("");

      grid.innerHTML = header + rows;
      grid.querySelectorAll("[data-workflow-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedWorkflowId = btn.dataset.workflowId;
          renderWorkflows();
        });
      });
    }

    const active = list.find((w) => w.id === state.selectedWorkflowId) || WORKFLOW_BLUEPRINTS.find((w) => w.id === state.selectedWorkflowId) || list[0];
    if (!active) {
      detail.innerHTML = `<div class="z-empty"><div class="z-empty-title">Select a workflow</div></div>`;
      return;
    }
    const effStatus = state.workflowPrefs[active.id] || active.status;
    const nextStatus = effStatus === "Ready" ? "Paused" : "Ready";
    const launchHref = `index.html?prompt=${encodeURIComponent(active.prompt)}`;

    detail.innerHTML = `
      <div class="dash-card-head">
        <h2 class="dash-panel-title">${UI.escapeHtml(active.title)}</h2>
        <span class="z-badge warning">Local Demo</span>
      </div>
      <p class="dash-card-desc">${UI.escapeHtml(active.summary)}</p>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Blueprint Steps</div>
        <ol class="dash-steps-list">${active.steps.map((s) => `<li>${UI.escapeHtml(s)}</li>`).join("")}</ol>
      </div>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Actions</div>
        <div class="dash-head-actions">
          <a href="${UI.escapeHtml(launchHref)}" class="z-btn z-btn-sm z-btn-primary">Launch in Workspace</a>
          <button type="button" class="z-btn z-btn-sm" id="copyWorkflowPromptBtn">Copy Prompt</button>
          <button type="button" class="z-btn z-btn-sm" id="toggleWorkflowStatusBtn">Mark ${UI.escapeHtml(nextStatus)}</button>
        </div>
      </div>`;

    document.getElementById("toggleWorkflowStatusBtn")?.addEventListener("click", () => {
      state.workflowPrefs[active.id] = nextStatus;
      saveWorkflowPrefs();
      renderWorkflows();
      UI.toast(`Updated local blueprint state to ${nextStatus}`, { type: "success" });
    });

    document.getElementById("copyWorkflowPromptBtn")?.addEventListener("click", (e) => {
      UI.copyText(active.prompt, e.currentTarget, "Workflow prompt copied");
    });
  }

  function renderProjects() {
    const grid = document.getElementById("projectsGrid");
    if (!grid) return;
    const list = getFilteredProjects();
    if (!list.length) {
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No projects in ${UI.escapeHtml(state.experienceMode)} mode</div><div>Switch experience mode in Settings or create projects in the Chat Workspace.</div></div>`;
      return;
    }
    grid.innerHTML = list
      .map(
        (p) => `
      <div class="dash-item-card">
        <div class="dash-card-head">
          <span class="dash-card-title">${UI.highlightHtml(p.name, state.searchQuery)}</span>
          <span class="z-badge ${p.isDemo ? "warning" : "neutral"}">${p.isDemo ? "Demo Data" : UI.escapeHtml(p.experienceMode || "personal")}</span>
        </div>
        <p class="dash-card-desc">${UI.highlightHtml(p.description || "No project description provided.", state.searchQuery)}</p>
        <div class="dash-card-meta">
          <span>${p.isDemo ? "Sample project" : "Workspace project"}</span>
          <a href="index.html" class="z-btn z-btn-sm">Open Workspace</a>
        </div>
      </div>`
      )
      .join("");
  }

  function renderActivity() {
    const feed = document.getElementById("activityFeedList");
    if (!feed) return;
    const items = getActivityEntries();
    if (!items.length) {
      feed.innerHTML = `<div class="z-empty"><div class="z-empty-title">No activity entries</div><div>No conversations or audit logs matched the active filter.</div></div>`;
      return;
    }
    feed.innerHTML = items
      .map((item) => {
        const when = item.timestamp ? new Date(item.timestamp).toLocaleString() : "Demo sample";
        const action = item.href ? `<a href="${UI.escapeHtml(item.href)}" class="z-btn z-btn-sm">Open</a>` : "";
        return `
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title">${UI.highlightHtml(item.title, state.searchQuery)}</div>
            <div class="dash-list-sub">${UI.highlightHtml(item.detail, state.searchQuery)}</div>
          </div>
          <div class="dash-list-meta">
            <span>${UI.escapeHtml(when)}</span>
            <span class="z-badge ${item.isDemo ? "warning" : "neutral"}">${item.isDemo ? "Demo" : UI.escapeHtml(item.kind)}</span>
            ${action}
          </div>
        </div>`;
      })
      .join("");
  }

  function renderPublicApis() {
    const grid = document.getElementById("publicApisGrid");
    const detail = document.getElementById("publicApiDetailPanel");
    if (!grid || !detail) return;

    const pub = state.publicApis;
    if (pub.error && !pub.entries.length) {
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">Public APIs Unavailable</div><div>${UI.escapeHtml(pub.error)}</div></div>`;
      detail.innerHTML = `<div class="z-empty"><div class="z-empty-title">Source Repository</div><div>${UI.escapeHtml(pub.source)}</div></div>`;
      return;
    }

    if (!pub.entries.length) {
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No matching APIs</div><div>Clear the search bar or relax Category / Auth / CORS filters.</div></div>`;
      detail.innerHTML = `<div class="z-empty"><div class="z-empty-title">No API selected</div></div>`;
      return;
    }

    const header = `
      <div class="dash-table-head" aria-hidden="true">
        <span>API</span>
        <span>Category</span>
        <span>Auth</span>
        <span>HTTPS / CORS</span>
      </div>`;

    const rows = pub.entries
      .map((item) => {
        const selected = pub.selectedUrl === item.url;
        const dotCls = item.https ? "ok" : "warn";
        return `
        <button type="button" class="dash-table-row ${selected ? "selected" : ""}" data-api-url="${UI.escapeHtml(item.url)}" role="option" aria-selected="${selected ? "true" : "false"}">
          <div class="dash-list-main">
            <span class="dash-row-name">${UI.highlightHtml(item.name, state.searchQuery)}</span>
            <span class="dash-row-id">${UI.highlightHtml(item.description, state.searchQuery)}</span>
          </div>
          <span class="dash-row-cell">${UI.escapeHtml(item.category)}</span>
          <span class="dash-row-cell mono">${UI.escapeHtml(item.auth)}</span>
          <span class="dash-row-state"><span class="dash-inline-dot ${dotCls}"></span>${item.https ? "HTTPS" : "HTTP"} · ${UI.escapeHtml(item.cors)}</span>
        </button>`;
      })
      .join("");

    grid.innerHTML = header + rows;
    grid.querySelectorAll("[data-api-url]").forEach((btn) => {
      btn.addEventListener("click", () => {
        pub.selectedUrl = btn.dataset.apiUrl;
        renderPublicApis();
      });
    });

    const active = pub.entries.find((e) => e.url === pub.selectedUrl) || pub.entries[0];
    if (!active) return;

    const workspacePrompt = `Design and implement a clean integration using the ${active.name} public API (${active.url}) in the ${active.category} category. Auth: ${active.auth}, HTTPS: ${active.https ? "Yes" : "No"}, CORS: ${active.cors}. Description: ${active.description}.`;
    const workspaceHref = `index.html?prompt=${encodeURIComponent(workspacePrompt)}`;

    detail.innerHTML = `
      <div class="dash-card-head">
        <h2 class="dash-panel-title">${UI.escapeHtml(active.name)}</h2>
        <span class="z-badge neutral">${UI.escapeHtml(active.category)}</span>
      </div>
      <p class="dash-card-desc">${UI.escapeHtml(active.description)}</p>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Endpoint &amp; Specs</div>
        <div class="dash-row-id">${UI.escapeHtml(active.url)}</div>
        <div class="dash-tag-row">
          <span class="dash-tag">Auth: ${UI.escapeHtml(active.auth)}</span>
          <span class="dash-tag">HTTPS: ${active.https ? "Yes" : "No"}</span>
          <span class="dash-tag">CORS: ${UI.escapeHtml(active.cors)}</span>
        </div>
      </div>
      <div class="dash-detail-section">
        <div class="dash-detail-label">Catalog Attribution</div>
        <div class="dash-card-desc">Showing ${pub.entries.length} of ${pub.filteredCount} matches (${pub.totalEntries} indexed from public-apis/public-apis).</div>
      </div>
      <div class="dash-detail-section">
        <div class="dash-head-actions">
          <a href="${UI.escapeHtml(workspaceHref)}" class="z-btn z-btn-sm z-btn-primary">Build in Workspace</a>
          <a href="${UI.escapeHtml(active.url)}" target="_blank" rel="noopener noreferrer" class="z-btn z-btn-sm">Open Docs</a>
          <button type="button" class="z-btn z-btn-sm" id="copyPublicApiUrlBtn">Copy URL</button>
        </div>
      </div>`;

    document.getElementById("copyPublicApiUrlBtn")?.addEventListener("click", (e) => {
      UI.copyText(active.url, e.currentTarget, "API URL copied");
    });
  }

  function renderAll() {
    renderHeaderAndBanner();
    renderOverview();
    renderModels();
    renderPublicApis();
    renderWorkflows();
    renderProjects();
    renderActivity();
  }

  function bindEvents() {
    document.querySelectorAll("#dashNav .dash-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    document.querySelectorAll("[data-switch-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.switchView));
    });

    document.getElementById("openDashSidebarBtn")?.addEventListener("click", openSidebar);
    document.getElementById("closeDashSidebarBtn")?.addEventListener("click", closeSidebar);
    document.getElementById("dashBackdrop")?.addEventListener("click", closeSidebar);

    const searchInput = document.getElementById("dashSearchInput");
    let pubApiSearchTimer = null;
    searchInput?.addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderAll();
      clearTimeout(pubApiSearchTimer);
      pubApiSearchTimer = setTimeout(() => {
        loadPublicApis(true);
      }, 160);
    });

    document.getElementById("publicApiCategorySelect")?.addEventListener("change", (e) => {
      state.publicApis.category = e.target.value || "all";
      loadPublicApis(true);
    });
    document.getElementById("publicApiAuthSelect")?.addEventListener("change", (e) => {
      state.publicApis.auth = e.target.value || "all";
      loadPublicApis(true);
    });
    document.getElementById("publicApiCorsSelect")?.addEventListener("change", (e) => {
      state.publicApis.cors = e.target.value || "all";
      loadPublicApis(true);
    });
    document.getElementById("resetDashSearchBtn")?.addEventListener("click", () => {
      if (searchInput) {
        searchInput.value = "";
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        searchInput.focus();
      }
    });

    document.querySelectorAll("#modelStatusTabs .cat-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        state.modelFilter = tab.dataset.modelFilter;
        document.querySelectorAll("#modelStatusTabs .cat-tab").forEach((t) => {
          const active = t === tab;
          t.classList.toggle("active", active);
          t.setAttribute("aria-selected", active ? "true" : "false");
        });
        renderModels();
      });
    });

    document.getElementById("modelSortSelect")?.addEventListener("change", (e) => {
      state.modelSort = e.target.value || "default";
      renderModels();
    });

    document.querySelectorAll("#activityTypeTabs .cat-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        state.activityFilter = tab.dataset.activityFilter;
        document.querySelectorAll("#activityTypeTabs .cat-tab").forEach((t) => {
          const active = t === tab;
          t.classList.toggle("active", active);
          t.setAttribute("aria-selected", active ? "true" : "false");
        });
        renderActivity();
      });
    });

    document.getElementById("dashNotifBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const panel = document.getElementById("dashNotifPanel");
      const open = panel.hidden;
      closePopovers();
      panel.hidden = !open;
      e.currentTarget.setAttribute("aria-expanded", open ? "true" : "false");
    });

    document.getElementById("markNotifsReadBtn")?.addEventListener("click", () => {
      state.notifications = state.notifications.map((n) => ({ ...n, unread: false }));
      renderNotifications();
    });

    document.getElementById("dashProfileBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = document.getElementById("dashProfileMenu");
      const open = menu.hidden;
      closePopovers();
      menu.hidden = !open;
      e.currentTarget.setAttribute("aria-expanded", open ? "true" : "false");
    });

    document.getElementById("dashLogoutBtn")?.addEventListener("click", async () => {
      closePopovers();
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

    document.getElementById("dashRefreshBtn")?.addEventListener("click", () => {
      loadDashboardData();
    });

    document.getElementById("themeDarkBtn")?.addEventListener("click", () => applyThemeChoice("dark"));
    document.getElementById("themeLightBtn")?.addEventListener("click", () => applyThemeChoice("light"));
    document.getElementById("expPersonalDashBtn")?.addEventListener("click", () => {
      applyExperienceChoice("personal");
      renderAll();
      if (state.authenticated) {
        apiJson("/api/user/settings", {
          method: "POST",
          body: JSON.stringify({ experienceMode: "personal" }),
        }).catch(() => {});
      }
    });
    document.getElementById("expBusinessDashBtn")?.addEventListener("click", () => {
      applyExperienceChoice("business");
      renderAll();
      if (state.authenticated) {
        apiJson("/api/user/settings", {
          method: "POST",
          body: JSON.stringify({ experienceMode: "business" }),
        }).catch(() => {});
      }
    });

    window.addEventListener("hashchange", () => {
      const next = window.location.hash.replace(/^#/, "");
      if (VALID_VIEWS.has(next) && next !== state.activeView) {
        switchView(next, false);
      }
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".dash-popover-wrap")) {
        closePopovers();
      }
    });

    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInput?.focus();
        searchInput?.select();
        return;
      }
      if (e.key === "Escape") {
        closeSidebar();
        closePopovers();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    initIcons();
    applyThemeChoice(state.theme);
    applyExperienceChoice(state.experienceMode);
    bindEvents();

    const hashView = window.location.hash.replace(/^#/, "");
    switchView(VALID_VIEWS.has(hashView) ? hashView : "overview", false);

    await loadDashboardData();
  });
})();
