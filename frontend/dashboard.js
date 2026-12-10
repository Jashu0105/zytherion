// ============================================================================
// ZYTHERION AI — COMMAND DASHBOARD CONTROLLER
// Connects to existing Zytherion endpoints when authenticated and clearly labels
// demo data when unauthenticated or when blueprint-only workflows are shown.
// ============================================================================
(function () {
  "use strict";

  const { apiJson, ensureValidToken } = window.ZytherionAPI;
  const UI = window.ZytherionUI;

  const DASH_ICON_PATHS = {
    overview: '<rect x="3" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="14" width="7" height="7" rx="1"></rect><rect x="3" y="14" width="7" height="7" rx="1"></rect>',
    models: '<rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M9 1v3"></path><path d="M15 1v3"></path><path d="M9 20v3"></path><path d="M15 20v3"></path><path d="M20 9h3"></path><path d="M20 14h3"></path><path d="M1 9h3"></path><path d="M1 14h3"></path>',
    workflows: '<polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line>',
    projects: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path>',
    menu: '<line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="18" x2="21" y2="18"></line>',
  };

  function dashIcon(name, size = 16) {
    if (DASH_ICON_PATHS[name]) {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${DASH_ICON_PATHS[name]}</svg>`;
    }
    return UI.iconSvg(name, size);
  }

  const DEMO_MODELS = [
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "demo/zytherion-reasoning",
      displayName: "Reasoning Preview Model",
      description: "Sample reasoning model entry shown when no authenticated provider session is active.",
      availabilityStatus: "demo",
      contextWindow: 128000,
      capabilities: { streaming: true, tools: true, reasoning: true },
      isDemo: true,
    },
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "demo/zytherion-fast",
      displayName: "Low-Latency Preview Model",
      description: "Sample fast-response model card for UI inspection before provider authentication.",
      availabilityStatus: "demo",
      contextWindow: 32768,
      capabilities: { streaming: true, tools: false, reasoning: false },
      isDemo: true,
    },
    {
      providerKey: "demo",
      providerName: "Demo Catalog",
      modelIdentifier: "demo/zytherion-offline",
      displayName: "Disconnected Endpoint Sample",
      description: "Illustrates how unavailable or unconfigured provider models appear in the registry.",
      availabilityStatus: "unavailable",
      contextWindow: 65536,
      capabilities: { streaming: false, tools: false, reasoning: false },
      isDemo: true,
    },
  ];

  const WORKFLOW_BLUEPRINTS = [
    {
      id: "wf-arch-audit",
      title: "Architecture Risk Review",
      category: "Engineering",
      status: "Ready",
      summary: "Structured pre-change inspection for API contracts, auth boundaries, and blast radius.",
      steps: [
        "Map entry points, route handlers, and data models in scope.",
        "Identify auth, CSP, and backward-compatibility invariants.",
        "Produce a scoped change plan with rollback criteria.",
      ],
      prompt: "Run an architecture risk review covering route contracts, auth checks, and rollback boundaries before editing.",
    },
    {
      id: "wf-ui-unslop",
      title: "Frontend Craft & Contrast Audit",
      category: "Design",
      status: "Ready",
      summary: "Redline pass across spacing, contrast, responsive breakpoints, and keyboard accessibility.",
      steps: [
        "Verify 4px spacing scale and aligned columns across cards and nav.",
        "Check Midnight Navy / Deep Navy contrast and restrained accent usage.",
        "Confirm mobile drawer navigation and zero horizontal overflow.",
      ],
      prompt: "Audit this frontend screen for spacing rhythm, contrast, keyboard focus states, and mobile overflow.",
    },
    {
      id: "wf-incident-triage",
      title: "Provider Fallback Triage",
      category: "Operations",
      status: "Paused",
      summary: "Diagnostic template for tracing latency spikes or fallback triggers across model providers.",
      steps: [
        "Inspect recent usage summary for error and fallback counts.",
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
      description: "Sample project illustrating scoped instructions and knowledge notes.",
      isDemo: true,
    },
    {
      id: "demo-proj-ui",
      name: "Interface Design System",
      experienceMode: "personal",
      description: "Sample design-system project preview prior to workspace login.",
      isDemo: true,
    },
  ];

  const DEMO_ACTIVITY = [
    {
      id: "demo-act-1",
      kind: "conversation",
      title: "Sample: Multi-provider latency comparison",
      detail: "Demo conversation entry • Sign in to view your real conversation history",
      timestamp: null,
      isDemo: true,
    },
    {
      id: "demo-act-2",
      kind: "audit",
      title: "Sample: Organization policy snapshot",
      detail: "Demo audit placeholder • Real logs load for workspace admins after login",
      timestamp: null,
      isDemo: true,
    },
  ];

  const VALID_VIEWS = new Set(["overview", "models", "workflows", "projects", "activity", "settings"]);

  const state = {
    activeView: "overview",
    authenticated: false,
    loading: true,
    searchQuery: "",
    modelFilter: "all",
    activityFilter: "all",
    selectedModelKey: null,
    selectedWorkflowId: WORKFLOW_BLUEPRINTS[0].id,
    workflowPrefs: loadWorkflowPrefs(),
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
      const raw = localStorage.getItem("zytherion_workflow_prefs");
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveWorkflowPrefs() {
    try {
      localStorage.setItem("zytherion_workflow_prefs", JSON.stringify(state.workflowPrefs));
    } catch {
      // Ignore storage quota restrictions
    }
  }

  function initIcons() {
    document.querySelectorAll("[data-dash-icon]").forEach((el) => {
      el.innerHTML = dashIcon(el.dataset.dashIcon, 16);
    });
    const iconMap = {
      dashSearchIcon: ["search", 14],
      clearSearchIcon: ["close", 14],
      dashNotifIcon: ["bell", 16],
      openSidebarIcon: ["menu", 16],
      closeSidebarIcon: ["close", 15],
    };
    Object.entries(iconMap).forEach(([id, [name, size]]) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = dashIcon(name, size);
    });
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
    const notifPanel = document.getElementById("dashNotifPanel");
    const profileMenu = document.getElementById("dashProfileMenu");
    if (notifPanel) notifPanel.hidden = true;
    if (profileMenu) profileMenu.hidden = true;
    document.getElementById("dashNotifBtn")?.setAttribute("aria-expanded", "false");
    document.getElementById("dashProfileBtn")?.setAttribute("aria-expanded", "false");
  }

  function switchView(view, updateHash = true) {
    const next = VALID_VIEWS.has(view) ? view : "overview";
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
        detail: "Sign in to load live model registry status, usage metrics, and projects.",
        unread: true,
      });
    } else {
      const availCount = state.models.filter((m) => m.availabilityStatus === "available").length;
      items.push({
        id: "live-models",
        title: `${availCount} live model${availCount === 1 ? "" : "s"} available`,
        detail: "Model availability reflects your active organization registry.",
        unread: availCount === 0,
      });
    }

    state.notifications = items;
    renderNotifications();
  }

  function renderNotifications() {
    const list = document.getElementById("dashNotifList");
    const badge = document.getElementById("dashNotifCount");
    const unreadCount = state.notifications.filter((n) => n.unread).length;
    if (badge) {
      badge.textContent = String(unreadCount);
      badge.hidden = unreadCount === 0;
    }
    if (!list) return;
    if (!state.notifications.length) {
      list.innerHTML = `<div class="dash-notif-item">No notifications.</div>`;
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
    state.loading = false;
    buildNotifications();
    renderAll();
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

  function getFilteredModels() {
    return state.models.filter((m) => {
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
      detail: `${c.experienceMode || "personal"} conversation • ${c.pinned ? "Pinned" : "Standard"}`,
      timestamp: c.updatedAt || c.createdAt || null,
      href: `index.html?convId=${encodeURIComponent(c.id)}`,
      isDemo: false,
    }));

    const auditItems = state.auditLogs.map((l, idx) => ({
      id: l._id || `audit-${idx}`,
      kind: "audit",
      title: l.summary || l.action || "Audit event",
      detail: `${l.action || "event"} • ${l.actorEmail || "system"}`,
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

    if (dot) {
      dot.className = `dash-status-dot ${healthOk ? "online" : "offline"}`;
    }
    if (statusText) {
      statusText.textContent = healthOk ? "API Reachable" : "API Offline";
    }
    if (statusMeta) {
      statusMeta.textContent = state.authenticated
        ? "Live authenticated session"
        : healthOk
        ? "Demo mode (not signed in)"
        : "No backend connection";
    }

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
      if (userRole) userRole.textContent = `${state.orgData?.membership?.role || "member"} • Live`;
      if (summary) summary.textContent = `${state.user.email} • ${state.orgData?.organization?.name || "Zytherion Technologies"}`;
      if (signInLink) signInLink.hidden = true;
      if (logoutBtn) logoutBtn.hidden = false;
      if (bannerBadge) {
        bannerBadge.className = "z-badge available";
        bannerBadge.textContent = "Live Workspace";
      }
      if (bannerText) {
        bannerText.textContent = "Models, usage statistics, and projects reflect live workspace API responses. Workflow blueprints remain local templates.";
      }
      if (bannerSignIn) bannerSignIn.hidden = true;
    } else {
      if (avatar) avatar.textContent = "G";
      if (userName) userName.textContent = "Guest Preview";
      if (userRole) userRole.textContent = "Demo Data";
      if (summary) summary.textContent = "Sign in to load live model availability and usage telemetry.";
      if (signInLink) signInLink.hidden = false;
      if (logoutBtn) logoutBtn.hidden = true;
      if (bannerBadge) {
        bannerBadge.className = "z-badge warning";
        bannerBadge.textContent = "Demo Data";
      }
      if (bannerText) {
        bannerText.textContent = healthOk
          ? "Server health check succeeded, but you are not signed in. Sample metrics and models below are Demo Data, not live AI connectivity."
          : "Backend API is unreachable. Showing offline Demo Data placeholders without live AI connectivity.";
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
        searchSummary.textContent = `Search "${q}": ${mCount} model${mCount === 1 ? "" : "s"}, ${wCount} workflow${wCount === 1 ? "" : "s"}, ${pCount} project${pCount === 1 ? "" : "s"}, ${aCount} activity item${aCount === 1 ? "" : "s"}.`;
      } else {
        searchBanner.hidden = true;
      }
    }
  }

  function renderOverview() {
    const welcome = document.getElementById("overviewWelcomeText");
    if (welcome) {
      const orgName = state.orgData?.organization?.name || "Zytherion Technologies";
      welcome.textContent = state.authenticated && state.user
        ? `${state.user.name || state.user.email} — ${orgName} (${state.experienceMode} view).`
        : `${orgName} command preview — sign in for live organization telemetry.`;
    }

    const statsGrid = document.getElementById("overviewStatsGrid");
    if (statsGrid) {
      if (state.loading) {
        statsGrid.innerHTML = `<div class="dash-stat-card"><div class="z-skeleton"></div></div>`.repeat(4);
      } else if (state.authenticated && state.usageSummary) {
        const totals = state.usageSummary.totals || {};
        const measured = totals.measuredUsage || {};
        const availModels = state.models.filter((m) => m.availabilityStatus === "available").length;
        statsGrid.innerHTML = `
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Requests (30d)</span><span class="z-badge available">Live</span></div>
            <div class="dash-stat-value">${(totals.requests ?? 0).toLocaleString()}</div>
            <div class="dash-stat-note">${totals.successfulRequests ?? 0} ok • ${totals.errorRequests ?? 0} errors</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Measured tokens</span><span class="z-badge available">Live</span></div>
            <div class="dash-stat-value">${(measured.totalTokens ?? 0).toLocaleString()}</div>
            <div class="dash-stat-note">${(measured.inputTokens ?? 0).toLocaleString()} in / ${(measured.outputTokens ?? 0).toLocaleString()} out</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Average latency</span><span class="z-badge available">Live</span></div>
            <div class="dash-stat-value">${totals.avgLatencyMs ?? 0} ms</div>
            <div class="dash-stat-note">Measured end-to-end</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Available models</span><span class="z-badge available">Live</span></div>
            <div class="dash-stat-value">${availModels}</div>
            <div class="dash-stat-note">${state.models.length} registered total</div>
          </div>`;
      } else {
        statsGrid.innerHTML = `
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Sample requests</span><span class="z-badge warning">Demo</span></div>
            <div class="dash-stat-value">142</div>
            <div class="dash-stat-note">Demo placeholder • Sign in for live data</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Sample tokens</span><span class="z-badge warning">Demo</span></div>
            <div class="dash-stat-value">84,210</div>
            <div class="dash-stat-note">Demo placeholder • Not measured usage</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Sample latency</span><span class="z-badge warning">Demo</span></div>
            <div class="dash-stat-value">610 ms</div>
            <div class="dash-stat-note">Demo placeholder • Not live telemetry</div>
          </div>
          <div class="dash-stat-card">
            <div class="dash-stat-top"><span class="dash-stat-label">Demo catalog models</span><span class="z-badge warning">Demo</span></div>
            <div class="dash-stat-value">${DEMO_MODELS.length}</div>
            <div class="dash-stat-note">No live provider session active</div>
          </div>`;
      }
    }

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
            <div class="dash-list-title">Express API Gateway</div>
            <div class="dash-list-sub">Endpoint /api/health (${UI.escapeHtml(state.health?.tagline || "Intelligence. Without Limits.")})</div>
          </div>
          <span class="z-badge ${healthOk ? "available" : "unavailable"}">${healthOk ? "Connected" : "Unreachable"}</span>
        </div>
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title">Database Layer</div>
            <div class="dash-list-sub">Storage mode reported by health check: ${UI.escapeHtml(dbMode)}</div>
          </div>
          <span class="z-badge ${healthOk ? "neutral" : "unavailable"}">${healthOk ? UI.escapeHtml(dbMode) : "Unknown"}</span>
        </div>
        <div class="dash-list-row">
          <div class="dash-list-main">
            <div class="dash-list-title">AI Model Connectivity</div>
            <div class="dash-list-sub">${
              state.authenticated
                ? `${availModels} live model(s) verified available in organization registry`
                : "Not authenticated — live provider credentials are not queried in guest preview"
            }</div>
          </div>
          <span class="z-badge ${state.authenticated ? (availModels > 0 ? "available" : "warning") : "warning"}">${
        state.authenticated ? (availModels > 0 ? "Live Registry" : "No Live Models") : "Demo Only"
      }</span>
        </div>`;
    }

    const projBox = document.getElementById("overviewProjectsList");
    if (projBox) {
      const list = getFilteredProjects().slice(0, 4);
      if (!list.length) {
        projBox.innerHTML = `<div class="z-empty"><div class="z-empty-title">No matching projects</div><div>Create a project in the Chat Workspace or clear your search filter.</div></div>`;
      } else {
        projBox.innerHTML = list
          .map(
            (p) => `
          <div class="dash-list-row">
            <div class="dash-list-main">
              <div class="dash-list-title">${UI.highlightHtml(p.name, state.searchQuery)}</div>
              <div class="dash-list-sub">${UI.escapeHtml(p.description || "No description")}</div>
            </div>
            <span class="z-badge ${p.isDemo ? "warning" : "neutral"}">${p.isDemo ? "Demo" : UI.escapeHtml(p.experienceMode || "personal")}</span>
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
      grid.innerHTML = list
        .map((m) => {
          const key = modelKey(m);
          const isSelected = state.selectedModelKey === key;
          const badgeCls = m.isDemo
            ? m.availabilityStatus === "unavailable"
              ? "unavailable"
              : "warning"
            : m.availabilityStatus === "available"
            ? "available"
            : m.availabilityStatus === "unverified"
            ? "unverified"
            : "unavailable";
          const badgeLabel = m.isDemo
            ? m.availabilityStatus === "unavailable"
              ? "Demo Unavailable"
              : "Demo Data"
            : m.availabilityStatus || "unknown";
          return `
          <button type="button" class="dash-item-card is-interactive ${isSelected ? "selected" : ""}" data-model-key="${UI.escapeHtml(key)}">
            <div class="dash-card-head">
              <span class="dash-card-title">${UI.highlightHtml(m.displayName, state.searchQuery)}</span>
              <span class="z-badge ${badgeCls}">${UI.escapeHtml(badgeLabel)}</span>
            </div>
            <p class="dash-card-desc">${UI.highlightHtml(m.description || "Model registered for Zytherion workspace routing.", state.searchQuery)}</p>
            <div class="dash-card-meta">
              <span>${UI.escapeHtml(m.providerName || m.providerKey || "Registry")}</span>
              <span>${m.contextWindow ? `${Number(m.contextWindow).toLocaleString()} ctx` : "Standard ctx"}</span>
            </div>
          </button>`;
        })
        .join("");

      grid.querySelectorAll("[data-model-key]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedModelKey = btn.dataset.modelKey;
          renderModels();
        });
      });
    }

    const active = list.find((m) => modelKey(m) === state.selectedModelKey) || state.models.find((m) => modelKey(m) === state.selectedModelKey) || list[0];
    if (!active) {
      detail.innerHTML = `<div class="z-empty"><div class="z-empty-title">No model selected</div><div>Select a model card when available.</div></div>`;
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
        <div class="dash-card-desc">${UI.escapeHtml(active.modelIdentifier)} • ${
      active.isDemo
        ? "Static preview entry (not connected to live provider)"
        : `Status: ${UI.escapeHtml(active.availabilityStatus || "unknown")}`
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
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No workflows match filter</div><div>Clear the header search to view all workflow blueprints.</div></div>`;
    } else {
      grid.innerHTML = list
        .map((wf) => {
          const isSelected = state.selectedWorkflowId === wf.id;
          const statusCls = wf.effectiveStatus === "Ready" ? "available" : "neutral";
          return `
          <button type="button" class="dash-item-card is-interactive ${isSelected ? "selected" : ""}" data-workflow-id="${UI.escapeHtml(wf.id)}">
            <div class="dash-card-head">
              <span class="dash-card-title">${UI.highlightHtml(wf.title, state.searchQuery)}</span>
              <span class="z-badge ${statusCls}">${UI.escapeHtml(wf.effectiveStatus)}</span>
            </div>
            <p class="dash-card-desc">${UI.highlightHtml(wf.summary, state.searchQuery)}</p>
            <div class="dash-card-meta">
              <span>${UI.escapeHtml(wf.category)} • Local Demo</span>
              <span>${wf.steps.length} steps</span>
            </div>
          </button>`;
        })
        .join("");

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
        <div class="dash-detail-label">Actions (Local Preference / Prompt Copy)</div>
        <div class="dash-head-actions">
          <button type="button" class="z-btn z-btn-sm" id="toggleWorkflowStatusBtn">Mark ${UI.escapeHtml(nextStatus)}</button>
          <button type="button" class="z-btn z-btn-sm z-btn-primary" id="copyWorkflowPromptBtn">Copy Prompt</button>
          <a href="index.html" class="z-btn z-btn-sm">Open Workspace</a>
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
      grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No projects found</div><div>Create projects inside the Chat Workspace or adjust your search filter.</div></div>`;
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

  function renderAll() {
    renderHeaderAndBanner();
    renderOverview();
    renderModels();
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
    searchInput?.addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderAll();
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
