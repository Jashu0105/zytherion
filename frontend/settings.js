// ============================================================================
// ZYTHERION AI — SETTINGS CONSOLE CONTROLLER
// Connects all genuinely supported user, provider, model, agent, prompt,
// conversation search, organization policy, and usage telemetry APIs.
// ============================================================================
(function () {
  "use strict";

  const { apiJson } = window.ZytherionAPI;
  const UI = window.ZytherionUI;

  const state = {
    activeSection: "account",
    requestedSection: "account",
    permissionsLoaded: false,
    canManageProviders: false,
    searchQuery: "",
    profile: null,
    settings: null,
    orgData: null,
    providers: [],
    models: [],
    modelDefaults: {},
    agents: [],
    prompts: [],
    auditLogs: [],
    usageSummary: null,
    dirtyPrefs: false,
    convSearchTimer: null,
    settingsSearchTimer: null,
  };

  function isAdminRole() {
    const role = state.orgData?.membership?.role;
    return role === "owner" || role === "admin";
  }

  function canManageProviders() {
    return Boolean(state.canManageProviders);
  }

  function normalizeSectionId(rawSection) {
    const s = String(rawSection || "").trim().replace(/^#/, "");
    if (!s) return "";
    if (s === "search") return "data-privacy";
    if (s === "preferences" || s === "general") return "appearance";
    return s;
  }

  function applyAdminVisibility(allowed) {
    state.permissionsLoaded = true;
    state.canManageProviders = Boolean(allowed);

    document.querySelectorAll('[data-admin-only="true"]').forEach((el) => {
      if (state.canManageProviders) {
        el.hidden = false;
      } else {
        el.remove();
      }
    });

    if (!state.canManageProviders) {
      if (state.requestedSection === "providers" || normalizeSectionId(window.location.hash) === "providers") {
        UI.toast("Administrator privileges are required to access Providers & API Keys.", { type: "error" });
        state.requestedSection = "account";
        switchSection("account", true);
      }
    } else if (state.requestedSection === "providers") {
      switchSection("providers", true);
    }
  }

  function populateSearchIcons() {
    ["settingsSearchIcon", "convSearchIconSettings", "auditSearchIcon"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = UI.iconSvg("search", 14);
    });
    UI.wirePasswordToggles(document);
    UI.wireSearchFields(document);
  }

  function switchSection(sectionId, updateUrl = true) {
    const normalized = normalizeSectionId(sectionId) || "account";
    if (normalized === "providers" && !canManageProviders()) {
      if (state.permissionsLoaded) {
        UI.toast("Administrator privileges are required to access Providers & API Keys.", { type: "error" });
      }
      if (updateUrl || state.permissionsLoaded) {
        return switchSection("account", true);
      }
      state.activeSection = "account";
      return;
    }

    const validEl = document.getElementById(`section-${normalized}`);
    const target = validEl && !validEl.hidden ? normalized : "account";
    state.activeSection = target;

    let activeBtn = null;
    document.querySelectorAll(".settings-nav-item").forEach((btn) => {
      const active = btn.dataset.section === target;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-current", active ? "page" : "false");
      if (active) activeBtn = btn;
    });
    if (activeBtn && window.innerWidth <= 860) {
      activeBtn.scrollIntoView({ behavior: "auto", inline: "center", block: "nearest" });
    }

    if (!state.searchQuery) {
      document.querySelectorAll(".settings-section").forEach((sec) => {
        sec.classList.remove("search-match");
        sec.classList.toggle("active", sec.id === `section-${target}`);
      });
    }

    if (updateUrl) {
      const url = new URL(window.location.href);
      url.hash = target;
      window.history.replaceState(null, "", url.toString());
    }
  }

  function resolveInitialSection() {
    const params = new URLSearchParams(window.location.search);
    const paramSec = normalizeSectionId(params.get("section") || params.get("tab"));
    const hashSec = normalizeSectionId(window.location.hash);
    const candidate = hashSec || paramSec || "account";
    state.requestedSection = candidate;
    if (candidate === "providers" && !canManageProviders()) {
      switchSection("account", false);
      return;
    }
    switchSection(candidate, false);
  }

  function filterSettingsSections(query) {
    const q = String(query || "").trim().toLowerCase();
    state.searchQuery = q;
    const emptyEl = document.getElementById("settingsSearchEmpty");
    const metaEl = document.getElementById("settingsSearchMeta");
    const sections = Array.from(document.querySelectorAll(".settings-section"));

    if (!q) {
      emptyEl.hidden = true;
      metaEl.textContent = "";
      sections.forEach((sec) => sec.classList.remove("search-match"));
      switchSection(state.activeSection, false);
      return;
    }

    let matchedSections = 0;
    sections.forEach((sec) => {
      const keywords = (sec.dataset.keywords || "").toLowerCase();
      const text = sec.textContent.toLowerCase();
      const isMatch = keywords.includes(q) || text.includes(q);
      sec.classList.remove("active");
      sec.classList.toggle("search-match", isMatch);
      if (isMatch) matchedSections += 1;
    });

    emptyEl.hidden = matchedSections > 0;
    metaEl.textContent =
      matchedSections > 0
        ? `Showing ${matchedSections} matching section${matchedSections === 1 ? "" : "s"}`
        : "0 matching sections";
  }

  function markPrefsDirty(dirty = true) {
    state.dirtyPrefs = dirty;
    document.getElementById("prefsSaveBar")?.classList.toggle("open", dirty);
  }

  function applySettingsToForm(s) {
    document.getElementById("themeSelect").value = s.theme || localStorage.getItem("theme") || "dark";
    document.getElementById("languageSelect").value = s.language || "en";
    document.getElementById("expModeSelect").value = s.experienceMode || "personal";
    document.getElementById("notificationsToggle").checked = s.notifications !== false;
    document.getElementById("fallbackToggle").checked = s.fallbackEnabled !== false;
    document.getElementById("autoModelToggle").checked = Boolean(s.autoModelSelection);
    document.getElementById("enableExportToggle").checked = s.enableExport !== false;
    document.getElementById("defaultModelSelect").disabled = Boolean(s.autoModelSelection);
    markPrefsDirty(false);
  }

  function renderAccountSection() {
    const user = state.profile?.user || {};
    const org = state.orgData?.organization || {};
    const role = state.orgData?.membership?.role || "owner";

    document.getElementById("orgSubtitle").textContent = `${org.name || "Zytherion Technologies"} • Role: ${role}`;
    document.getElementById("accountRoleBadge").textContent = `Role: ${role.toUpperCase()}`;
    document.getElementById("accountEmailText").textContent = user.email || "Unavailable";
    document.getElementById("accountMetaText").textContent = `Account age: ${user.accountAge || "1 day"} • Last login: ${
      user.lastLogin ? new Date(user.lastLogin).toLocaleString() : "Current session"
    }`;

    const badge = document.getElementById("verifiedBadge");
    if (user.verified) {
      badge.className = "z-badge available";
      badge.textContent = "Email Verified";
    } else {
      badge.className = "z-badge warning";
      badge.textContent = "Unverified (Sign-in enabled)";
    }
  }

  function renderModelsSection() {
    const sel = document.getElementById("defaultModelSelect");
    const isAdmin = canManageProviders();
    const selectable = state.models.filter(
      (m) => m.availabilityStatus === "available" || m.availabilityStatus === "unverified"
    );
    sel.innerHTML = selectable.length
      ? selectable
          .map((m) => {
            const label = isAdmin
              ? `${m.displayName} (${m.providerName} • ${m.availabilityStatus})`
              : m.displayName;
            return `<option value="${UI.escapeHtml(m.providerKey)}::${UI.escapeHtml(m.modelIdentifier)}">${UI.escapeHtml(
              label
            )}</option>`;
          })
          .join("")
      : `<option value="">No available models configured</option>`;

    const defProv = state.settings?.defaultProviderKey || state.modelDefaults?.userDefaultProviderKey;
    const defMod = state.settings?.defaultModelId || state.modelDefaults?.userDefaultModelId;
    if (defProv && defMod) {
      const candidate = `${defProv}::${defMod}`;
      if (Array.from(sel.options).some((o) => o.value === candidate)) {
        sel.value = candidate;
      }
    }
    sel.disabled = document.getElementById("autoModelToggle").checked;

    const chainEl = document.getElementById("fallbackChainList");
    if (chainEl && isAdmin) {
      const chain = state.orgData?.settings?.fallbackChain || [];
      chainEl.textContent = chain.length
        ? chain.map((item, idx) => `${idx + 1}. ${item.providerKey} / ${item.modelId}`).join("   →   ")
        : "No fallback chain entries configured.";
    }
  }

  function formatProviderStatus(status) {
    const labels = {
      connected: "Connected",
      configured: "Configured",
      missing_credentials: "Missing API Key",
      disabled: "Disabled",
      error: "Connection Error",
    };
    return labels[status] || status || "Unknown";
  }

  function renderProvidersSection() {
    if (!canManageProviders()) return;
    const container = document.getElementById("providersContainer");
    const rbacBadge = document.getElementById("providerRbacBadge");
    if (!container || !rbacBadge) return;
    const canAdmin = true;
    rbacBadge.className = "z-badge available";
    rbacBadge.textContent = "Admin Write Access";

    if (!state.providers.length) {
      container.innerHTML = `<div class="z-empty"><div class="z-empty-title">No providers loaded</div></div>`;
      return;
    }

    container.innerHTML = "";
    for (const p of state.providers) {
      const card = document.createElement("div");
      card.className = "resource-card";
      card.dataset.provider = p.providerKey;
      const statusBadgeClass =
        p.status === "connected" || p.status === "configured"
          ? "available"
          : p.status === "disabled"
          ? "disabled"
          : "unavailable";

      const keyInputId = `provKey_${p.providerKey}`;
      card.innerHTML = `
        <div class="resource-card-head">
          <div>
            <div class="setting-title">
              <span>${UI.escapeHtml(p.displayName)}</span>
              <span class="z-badge ${statusBadgeClass}">${UI.escapeHtml(formatProviderStatus(p.status))}</span>
            </div>
            <div class="setting-desc">${UI.escapeHtml(p.description || "")}</div>
            <div class="setting-desc">Source: <strong>${UI.escapeHtml(p.credentialSource)}</strong>${
        p.maskedKey ? ` (${UI.escapeHtml(p.maskedKey)})` : ""
      }</div>
          </div>
          <div class="stack-row">
            <label class="z-switch" title="Enable provider">
              <input type="checkbox" class="prov-enabled" role="switch" ${p.enabled ? "checked" : ""} ${
        !canAdmin ? "disabled" : ""
      } aria-label="Enable ${UI.escapeHtml(p.displayName)}">
              <span class="z-switch-track"></span>
            </label>
            <button type="button" class="z-icon-btn sm prov-menu-btn" aria-label="Provider actions">${UI.iconSvg(
              "more",
              15
            )}</button>
          </div>
        </div>
        ${
          p.lastError
            ? `<div class="z-badge error">${UI.escapeHtml(p.lastError)}</div>`
            : ""
        }
        <div>
          <label class="field-label">Base URL</label>
          <input type="url" class="z-input prov-baseurl" value="${UI.escapeHtml(p.baseUrl || "")}" ${
        !canAdmin ? "disabled" : ""
      } placeholder="https://...">
        </div>
        <div>
          <label class="field-label" for="${keyInputId}">API Key (Write-Only Encrypted)</label>
          <div class="z-password-field">
            <input type="password" id="${keyInputId}" class="z-input prov-apikey" ${
        !canAdmin ? "disabled" : ""
      } placeholder="${p.hasCredentials ? "Configured — enter new key to replace" : "Enter API key..."}" autocomplete="off">
            <button type="button" class="z-icon-btn sm z-password-toggle" data-toggle-password="${keyInputId}"></button>
          </div>
        </div>
        <div class="stack-row">
          <button type="button" class="z-btn z-btn-sm prov-test-btn" ${!canAdmin ? "disabled" : ""}>Test Connection</button>
          <button type="button" class="z-btn z-btn-sm z-btn-primary prov-save-btn" ${!canAdmin ? "disabled" : ""}>Save &amp; Verify</button>
        </div>
      `;

      const testProvider = async (triggerBtn) => {
        if (triggerBtn) {
          triggerBtn.classList.add("is-loading");
          triggerBtn.disabled = true;
        }
        try {
          const res = await apiJson(`/api/providers/${encodeURIComponent(p.providerKey)}/test`, { method: "POST" });
          UI.toast(`${p.displayName}: ${res.provider.status}`, { type: "success" });
          await reloadProvidersAndModels();
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        } finally {
          if (triggerBtn) {
            triggerBtn.classList.remove("is-loading");
            triggerBtn.disabled = !canAdmin;
          }
        }
      };

      const clearDbKey = async () => {
        const confirmed = await UI.confirmDialog({
          title: `Clear Stored Key for ${p.displayName}?`,
          message: "This removes the database-stored encrypted API key. Environment fallback keys (if any) remain unaffected.",
          confirmLabel: "Clear Key",
          danger: true,
        });
        if (!confirmed) return;
        try {
          await apiJson(`/api/providers/${encodeURIComponent(p.providerKey)}`, {
            method: "PUT",
            body: JSON.stringify({ clearKey: true }),
          });
          UI.toast(`Cleared stored database key for ${p.displayName}`, { type: "success" });
          await reloadProvidersAndModels();
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        }
      };

      card.querySelector(".prov-save-btn").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const enabled = card.querySelector(".prov-enabled").checked;
        const baseUrl = card.querySelector(".prov-baseurl").value.trim();
        const apiKey = card.querySelector(".prov-apikey").value.trim();
        btn.disabled = true;
        btn.classList.add("is-loading");
        try {
          await apiJson(`/api/providers/${encodeURIComponent(p.providerKey)}`, {
            method: "PUT",
            body: JSON.stringify({ enabled, baseUrl, ...(apiKey ? { apiKey } : {}) }),
          });
          UI.toast(`Saved ${p.displayName} configuration`, { type: "success" });
          await reloadProvidersAndModels();
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        } finally {
          btn.disabled = !canAdmin;
          btn.classList.remove("is-loading");
        }
      });

      card.querySelector(".prov-test-btn").addEventListener("click", (e) => testProvider(e.currentTarget));

      card.querySelector(".prov-menu-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        UI.openContextMenu({
          anchorEl: e.currentTarget,
          items: [
            {
              label: "Copy Base URL",
              icon: "copy",
              disabled: !p.baseUrl,
              onSelect: () => UI.copyText(p.baseUrl || "", null, "Base URL copied"),
            },
            {
              label: "Test Connection",
              icon: "play",
              disabled: !canAdmin,
              onSelect: () => testProvider(null),
            },
            p.credentialSource === "database" ? { separator: true } : null,
            p.credentialSource === "database"
              ? {
                  label: "Clear Stored DB Key",
                  icon: "trash",
                  danger: true,
                  disabled: !canAdmin,
                  onSelect: clearDbKey,
                }
              : null,
          ],
        });
      });

      container.appendChild(card);
    }

    UI.wirePasswordToggles(container);
  }

  function renderAgentsSection() {
    const list = document.getElementById("settingsAgentsList");
    if (!state.agents.length) {
      list.innerHTML = `<div class="z-empty"><div class="z-empty-title">No agents found</div></div>`;
      return;
    }

    list.innerHTML = "";
    for (const agent of state.agents) {
      const card = document.createElement("div");
      card.className = "resource-card";
      const perms = Object.entries(agent.toolPermissions || {})
        .filter(([, v]) => v)
        .map(([k]) => k);

      card.innerHTML = `
        <div class="resource-card-head">
          <div>
            <div class="setting-title">
              <span>${UI.escapeHtml(agent.name)}</span>
              <span class="z-badge">${agent.isBuiltIn ? "Core" : "Custom"}</span>
            </div>
            <div class="setting-desc">${UI.escapeHtml(agent.category)} • Scope: ${UI.escapeHtml(agent.experienceScope)}</div>
          </div>
          <button type="button" class="z-icon-btn sm agent-menu-btn" aria-label="Agent actions">${UI.iconSvg("more", 15)}</button>
        </div>
        <div class="setting-desc">${UI.escapeHtml(agent.description || "")}</div>
        <div class="stack-row">
          ${perms.map((p) => `<span class="z-badge neutral">${UI.escapeHtml(p)}</span>`).join("")}
        </div>
      `;

      const duplicateAgent = async () => {
        try {
          const res = await apiJson("/api/agents", {
            method: "POST",
            body: JSON.stringify({
              name: `Copy of ${agent.name}`.slice(0, 80),
              description: agent.description || "",
              category: agent.category || "general",
              experienceScope: agent.experienceScope || "personal",
              systemInstructions: agent.systemInstructions,
              providerKey: agent.providerKey || null,
              modelId: agent.modelId || null,
              modelSelectionMode: agent.modelSelectionMode || "default",
              toolPermissions: agent.toolPermissions || {},
            }),
          });
          UI.toast(`Duplicated agent as '${res.agent.name}'`, { type: "success" });
          const fresh = await apiJson("/api/agents");
          state.agents = fresh.agents || [];
          renderAgentsSection();
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        }
      };

      const deleteAgent = async () => {
        const ok = await UI.confirmDialog({
          title: `Delete Agent '${agent.name}'?`,
          message: "This custom agent configuration will be permanently removed.",
          confirmLabel: "Delete Agent",
          danger: true,
        });
        if (!ok) return;
        try {
          await apiJson(`/api/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
          state.agents = state.agents.filter((a) => a.id !== agent.id);
          renderAgentsSection();
          UI.toast(`Deleted agent '${agent.name}'`, { type: "success" });
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        }
      };

      card.querySelector(".agent-menu-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        UI.openContextMenu({
          anchorEl: e.currentTarget,
          items: [
            {
              label: "Copy System Instructions",
              icon: "copy",
              onSelect: () => UI.copyText(agent.systemInstructions || "", null, "Agent instructions copied"),
            },
            {
              label: "Duplicate as Custom Agent",
              icon: "duplicate",
              onSelect: duplicateAgent,
            },
            !agent.isBuiltIn ? { separator: true } : null,
            !agent.isBuiltIn
              ? {
                  label: "Delete Custom Agent",
                  icon: "trash",
                  danger: true,
                  onSelect: deleteAgent,
                }
              : null,
          ],
        });
      });

      list.appendChild(card);
    }
  }

  function renderPromptsSection() {
    const list = document.getElementById("settingsPromptsList");
    if (!state.prompts.length) {
      list.innerHTML = `<div class="z-empty"><div class="z-empty-title">No saved prompts yet</div><div>Create reusable prompts above to insert them cleanly into any workspace chat.</div></div>`;
      return;
    }

    list.innerHTML = "";
    for (const p of state.prompts) {
      const card = document.createElement("div");
      card.className = "resource-card";
      card.innerHTML = `
        <div class="resource-card-head">
          <div>
            <div class="setting-title">
              <span>${UI.escapeHtml(p.title)}</span>
              <span class="z-badge neutral">${UI.escapeHtml(p.category || "general")}</span>
            </div>
          </div>
          <button type="button" class="z-icon-btn sm prompt-menu-btn" aria-label="Prompt actions">${UI.iconSvg("more", 15)}</button>
        </div>
        <div class="setting-desc">${UI.escapeHtml(p.content)}</div>
        <div class="stack-row">
          <button type="button" class="z-btn z-btn-sm prompt-copy-btn">Copy Text</button>
          <button type="button" class="z-btn z-btn-sm prompt-dup-btn">Duplicate</button>
        </div>
      `;

      const duplicatePrompt = async () => {
        try {
          const res = await apiJson("/api/user/prompts", {
            method: "POST",
            body: JSON.stringify({
              title: `Copy of ${p.title}`.slice(0, 80),
              content: p.content,
              category: p.category || "general",
              experienceMode: p.experienceMode || "personal",
            }),
          });
          state.prompts = res.prompts || [];
          renderPromptsSection();
          UI.toast(`Duplicated '${p.title}'`, { type: "success" });
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        }
      };

      const deletePrompt = async () => {
        const ok = await UI.confirmDialog({
          title: `Delete Prompt '${p.title}'?`,
          message: "This saved prompt template will be removed from your profile.",
          confirmLabel: "Delete Prompt",
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await apiJson(`/api/user/prompts/${encodeURIComponent(p.id)}`, { method: "DELETE" });
          state.prompts = res.prompts || [];
          renderPromptsSection();
          UI.toast("Prompt deleted", { type: "success" });
        } catch (err) {
          UI.toast(err.message, { type: "error" });
        }
      };

      card.querySelector(".prompt-copy-btn").addEventListener("click", (e) =>
        UI.copyText(p.content, e.currentTarget, "Prompt copied")
      );
      card.querySelector(".prompt-dup-btn").addEventListener("click", duplicatePrompt);
      card.querySelector(".prompt-menu-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        UI.openContextMenu({
          anchorEl: e.currentTarget,
          items: [
            { label: "Copy Prompt Content", icon: "copy", onSelect: () => UI.copyText(p.content, null, "Prompt copied") },
            { label: "Duplicate Prompt", icon: "duplicate", onSelect: duplicatePrompt },
            { separator: true },
            { label: "Delete Prompt", icon: "trash", danger: true, onSelect: deletePrompt },
          ],
        });
      });

      list.appendChild(card);
    }
  }

  function renderOrganizationSection() {
    const org = state.orgData?.organization || {};
    const orgSettings = state.orgData?.settings || {};
    const canAdmin = isAdminRole();

    document.getElementById("orgNameTitle").textContent = org.name || "Zytherion Technologies";
    document.getElementById("orgCollabNote").textContent =
      org.tagline + " — " + (state.orgData?.experiences?.business?.collaborationFoundation?.note || "");
    document.getElementById("orgStatusBadge").textContent = (org.status || "active").toUpperCase();
    document.getElementById("orgMembersBadge").textContent = `${state.orgData?.memberCount ?? 1} member${
      state.orgData?.memberCount === 1 ? "" : "s"
    }`;

    const fb = document.getElementById("orgFallbackToggle");
    const ws = document.getElementById("orgWebSearchToggle");
    const ca = document.getElementById("orgCustomAgentsToggle");
    const saveBtn = document.getElementById("saveOrgPolicyBtn");

    fb.checked = orgSettings.fallbackEnabled !== false;
    ws.checked = orgSettings.allowExternalWebSearch !== false;
    ca.checked = orgSettings.allowCustomAgents !== false;

    fb.disabled = !canAdmin;
    ws.disabled = !canAdmin;
    ca.disabled = !canAdmin;
    saveBtn.disabled = !canAdmin;

    renderAuditLogsList();
  }

  function renderAuditLogsList() {
    const box = document.getElementById("auditLogsList");
    const q = (document.getElementById("auditFilterInput")?.value || "").trim().toLowerCase();
    const filtered = state.auditLogs.filter((l) => {
      if (!q) return true;
      return `${l.action} ${l.summary} ${l.actorEmail}`.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      box.innerHTML = `<div class="z-empty"><div class="z-empty-title">No matching audit entries</div></div>`;
      return;
    }

    box.innerHTML = filtered
      .slice(0, 30)
      .map(
        (l) => `
      <div class="kv-row" style="margin-bottom:8px;">
        <div class="setting-info">
          <div class="setting-title">
            <span class="z-badge">${UI.highlightHtml(l.action, q)}</span>
            <span>${UI.highlightHtml(l.summary, q)}</span>
          </div>
          <div class="setting-desc">${UI.highlightHtml(l.actorEmail || "system", q)} • ${new Date(l.createdAt).toLocaleString()}</div>
        </div>
      </div>`
      )
      .join("");
  }

  function renderUsageTelemetry(usage) {
    const container = document.getElementById("usageTelemetryBox");
    const t = usage?.totals || {};
    const m = t.measuredUsage || {};
    const c = t.estimatedCost || {};
    const byModel = usage?.byModel || [];

    container.innerHTML = `
      <div class="stats-grid" style="margin-bottom:14px;">
        <div class="stat-box">
          <div class="stat-label">Total Requests</div>
          <div class="stat-value">${t.requests ?? 0}</div>
          <div class="stat-note">${t.successfulRequests ?? 0} ok • ${t.fallbackRequests ?? 0} fallback • ${t.errorRequests ?? 0} errors</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Measured Tokens</div>
          <div class="stat-value">${(m.totalTokens ?? 0).toLocaleString()}</div>
          <div class="stat-note">${(m.inputTokens ?? 0).toLocaleString()} in / ${(m.outputTokens ?? 0).toLocaleString()} out</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Telemetry Cost Est.</div>
          <div class="stat-value">$${Number(c.totalUsd || 0).toFixed(5)}</div>
          <div class="stat-note">${c.requestsWithEstimatedCost ?? 0} rated ${
      (c.requestsWithEstimatedCost ?? 0) === 1 ? "request" : "requests"
    } (not an invoice)</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Avg Latency</div>
          <div class="stat-value">${t.avgLatencyMs ?? 0}ms</div>
          <div class="stat-note">End-to-end measured</div>
        </div>
      </div>
      <div class="setting-desc" style="margin-bottom:12px;">
        <strong>Measurement Policy:</strong> ${UI.escapeHtml(m.note || "")} ${UI.escapeHtml(c.note || "")}
      </div>
      <div class="subcard-grid">
        ${
          byModel.length
            ? byModel
                .map(
                  (row) => `
          <div class="resource-card">
            <div class="setting-title">${UI.escapeHtml(row.providerKey)} / ${UI.escapeHtml(row.modelId)}</div>
            <div class="setting-desc">${row.requests} reqs • ${row.measuredInputTokens}/${row.measuredOutputTokens} tokens • $${Number(
                    row.estimatedCostUsd || 0
                  ).toFixed(5)} est • ${row.avgLatencyMs}ms</div>
          </div>`
                )
                .join("")
            : `<div class="z-empty"><div class="z-empty-title">No recorded requests in this window</div></div>`
        }
      </div>
    `;
  }

  async function reloadProvidersAndModels() {
    if (!canManageProviders()) {
      const modelRes = await apiJson("/api/models");
      state.providers = [];
      state.models = modelRes.models || [];
      state.modelDefaults = modelRes.defaults || {};
      renderModelsSection();
      return;
    }
    const [provRes, modelRes] = await Promise.all([apiJson("/api/providers"), apiJson("/api/models?includeAll=true")]);
    state.providers = provRes.providers || [];
    state.models = modelRes.models || [];
    state.modelDefaults = modelRes.defaults || {};
    renderProvidersSection();
    renderModelsSection();
  }

  async function loadAllData() {
    try {
      const [profileRes, setRes, orgRes, modelRes, agentRes, promptRes, usageRes, auditRes] =
        await Promise.all([
          apiJson("/api/user/profile"),
          apiJson("/api/user/settings"),
          apiJson("/api/org"),
          apiJson("/api/models"),
          apiJson("/api/agents"),
          apiJson("/api/user/prompts"),
          apiJson("/api/usage/summary?days=30"),
          apiJson("/api/org/audit-logs").catch(() => ({ logs: [] })),
        ]);

      const providerAdminAllowed = Boolean(
        orgRes?.permissions?.canManageProviders ?? profileRes?.permissions?.canManageProviders
      );
      let provRes = { providers: [] };
      let adminAllModelsRes = null;
      if (providerAdminAllowed) {
        [provRes, adminAllModelsRes] = await Promise.all([
          apiJson("/api/providers"),
          apiJson("/api/models?includeAll=true"),
        ]);
      }

      state.profile = profileRes;
      state.settings = setRes.settings || {};
      state.orgData = orgRes;
      state.providers = provRes.providers || [];
      const effectiveModelsPayload = adminAllModelsRes || modelRes;
      state.models = effectiveModelsPayload.models || [];
      state.modelDefaults = effectiveModelsPayload.defaults || {};
      state.agents = agentRes.agents || [];
      state.prompts = promptRes.prompts || [];
      state.usageSummary = usageRes;
      state.auditLogs = auditRes.logs || [];

      applyAdminVisibility(providerAdminAllowed);
      renderAccountSection();
      applySettingsToForm(state.settings);
      renderModelsSection();
      if (providerAdminAllowed) {
        renderProvidersSection();
      }
      renderAgentsSection();
      renderPromptsSection();
      renderOrganizationSection();
      renderUsageTelemetry(usageRes);
    } catch (err) {
      document.getElementById("orgSubtitle").textContent = "Failed to load settings";
      UI.toast(err.message || "Failed to load settings", { type: "error" });
    }
  }

  async function savePreferences() {
    const btn = document.getElementById("saveSettingsBtn");
    btn.disabled = true;
    btn.classList.add("is-loading");

    const theme = document.getElementById("themeSelect").value;
    const language = document.getElementById("languageSelect").value;
    const experienceMode = document.getElementById("expModeSelect").value;
    const notifications = document.getElementById("notificationsToggle").checked;
    const fallbackEnabled = document.getElementById("fallbackToggle").checked;
    const autoModelSelection = document.getElementById("autoModelToggle").checked;
    const enableExport = document.getElementById("enableExportToggle").checked;
    const modelVal = document.getElementById("defaultModelSelect").value;

    let defaultProviderKey = state.settings?.defaultProviderKey;
    let defaultModelId = state.settings?.defaultModelId;
    if (modelVal && modelVal.includes("::")) {
      [defaultProviderKey, defaultModelId] = modelVal.split("::");
    }

    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("theme", theme);
    localStorage.setItem("zytherion_exp_mode", experienceMode);

    try {
      const res = await apiJson("/api/user/settings", {
        method: "POST",
        body: JSON.stringify({
          theme,
          language,
          experienceMode,
          notifications,
          fallbackEnabled,
          autoModelSelection,
          enableExport,
          defaultProviderKey,
          defaultModelId,
        }),
      });
      state.settings = res.settings;
      markPrefsDirty(false);
      UI.toast("Preferences saved cleanly", { type: "success" });
    } catch (err) {
      UI.toast(err.message, { type: "error" });
    } finally {
      btn.disabled = false;
      btn.classList.remove("is-loading");
    }
  }

  async function runConversationSearch() {
    const q = document.getElementById("searchQueryInput").value.trim();
    const box = document.getElementById("searchResultsBox");
    const btn = document.getElementById("runSearchBtn");
    if (!q) {
      box.innerHTML = `<div class="z-empty"><div class="z-empty-title">Enter a keyword</div><div>Search titles and persisted message text across your conversations.</div></div>`;
      return;
    }

    btn.disabled = true;
    box.innerHTML = `<div class="z-empty"><span class="z-spinner"></span><div>Searching persisted conversations...</div></div>`;
    try {
      const res = await apiJson(`/api/conversations?q=${encodeURIComponent(q)}`);
      const convs = res.conversations || [];
      if (!convs.length) {
        box.innerHTML = `<div class="z-empty"><div class="z-empty-title">No matching conversations</div><div>Try a different keyword or broaden your search.</div></div>`;
        return;
      }

      box.innerHTML = "";
      for (const c of convs) {
        const card = document.createElement("div");
        card.className = "resource-card";
        const head = document.createElement("div");
        head.className = "resource-card-head";

        const left = document.createElement("div");
        const titleEl = document.createElement("div");
        titleEl.className = "setting-title";
        const rawTitle = c.title || "Untitled Conversation";
        titleEl.textContent = rawTitle;
        if (q) {
          titleEl.innerHTML = UI.highlightHtml(titleEl.textContent, q);
        }

        const metaEl = document.createElement("div");
        metaEl.className = "setting-desc";
        metaEl.textContent = `${c.experienceMode} • ${c.messageCount || 0} messages • ${c.selectedModelId || "default model"}`;

        left.appendChild(titleEl);
        left.appendChild(metaEl);

        const openLink = document.createElement("a");
        openLink.className = "z-btn z-btn-sm z-btn-primary";
        openLink.href = `index.html?convId=${encodeURIComponent(c.id)}`;
        openLink.textContent = "Open";

        head.appendChild(left);
        head.appendChild(openLink);
        card.appendChild(head);
        box.appendChild(card);
      }
    } catch (err) {
      box.innerHTML = `<div class="z-empty"><div class="z-empty-title danger-text">Search failed</div><div>${UI.escapeHtml(
        err.message
      )}</div></div>`;
    } finally {
      btn.disabled = false;
    }
  }

  function bindEvents() {
    document.querySelectorAll(".settings-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.searchQuery) {
          document.getElementById("settingsSearchInput").value = "";
          UI.wireSearchFields(document);
          filterSettingsSections("");
        }
        switchSection(btn.dataset.section);
      });
    });

    document.getElementById("settingsSearchInput").addEventListener("input", (e) => {
      clearTimeout(state.settingsSearchTimer);
      state.settingsSearchTimer = setTimeout(() => filterSettingsSections(e.target.value), 140);
    });
    document.getElementById("resetSettingsSearchBtn").addEventListener("click", () => {
      const input = document.getElementById("settingsSearchInput");
      input.value = "";
      input.dispatchEvent(new Event("input"));
      filterSettingsSections("");
    });

    // Preference dirty tracking
    [
      "themeSelect",
      "languageSelect",
      "expModeSelect",
      "notificationsToggle",
      "fallbackToggle",
      "autoModelToggle",
      "defaultModelSelect",
      "enableExportToggle",
    ].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", () => markPrefsDirty(true));
    });

    document.getElementById("autoModelToggle").addEventListener("change", (e) => {
      document.getElementById("defaultModelSelect").disabled = e.target.checked;
    });

    window.addEventListener("hashchange", () => {
      const requested = normalizeSectionId(window.location.hash) || "account";
      state.requestedSection = requested;
      switchSection(requested, false);
    });

    document.getElementById("saveSettingsBtn").addEventListener("click", savePreferences);
    document.getElementById("discardPrefsBtn").addEventListener("click", () => {
      if (state.settings) applySettingsToForm(state.settings);
    });

    document.getElementById("copyEmailBtn").addEventListener("click", (e) => {
      UI.copyText(state.profile?.user?.email || "", e.currentTarget, "Email address copied");
    });

    document.getElementById("changePwBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await apiJson("/api/user/change-password", {
          method: "POST",
          body: JSON.stringify({
            currentPassword: document.getElementById("secCurrentPw").value,
            newPassword: document.getElementById("secNewPw").value,
            confirmPassword: document.getElementById("secConfirmPw").value,
          }),
        });
        document.getElementById("secCurrentPw").value = "";
        document.getElementById("secNewPw").value = "";
        document.getElementById("secConfirmPw").value = "";
        UI.toast(res.message || "Password updated", { type: "success" });
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("refreshModelsBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const endpoint = canManageProviders() ? "/api/models?refresh=true&includeAll=true" : "/api/models";
        const fresh = await apiJson(endpoint);
        state.models = fresh.models || [];
        state.modelDefaults = fresh.defaults || state.modelDefaults;
        renderModelsSection();
        UI.toast(canManageProviders() ? "Live model availability refreshed" : "Model catalog synced", { type: "success" });
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("createPromptBtn").addEventListener("click", async () => {
      const title = document.getElementById("promptTitleInput").value.trim();
      const category = document.getElementById("promptCategoryInput").value;
      const content = document.getElementById("promptContentInput").value.trim();
      if (!title || !content) return UI.toast("Title and prompt content are required", { type: "error" });
      try {
        const res = await apiJson("/api/user/prompts", {
          method: "POST",
          body: JSON.stringify({ title, category, content, experienceMode: state.settings?.experienceMode || "personal" }),
        });
        state.prompts = res.prompts || [];
        document.getElementById("promptTitleInput").value = "";
        document.getElementById("promptContentInput").value = "";
        renderPromptsSection();
        UI.toast("Prompt saved", { type: "success" });
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      }
    });

    document.getElementById("runSearchBtn").addEventListener("click", runConversationSearch);
    document.getElementById("searchQueryInput").addEventListener("input", () => {
      clearTimeout(state.convSearchTimer);
      state.convSearchTimer = setTimeout(() => {
        if (document.getElementById("searchQueryInput").value.trim()) runConversationSearch();
        else document.getElementById("searchResultsBox").innerHTML = "";
      }, 280);
    });

    document.getElementById("saveOrgPolicyBtn").addEventListener("click", async () => {
      try {
        const res = await apiJson("/api/org/settings", {
          method: "PUT",
          body: JSON.stringify({
            fallbackEnabled: document.getElementById("orgFallbackToggle").checked,
            allowExternalWebSearch: document.getElementById("orgWebSearchToggle").checked,
            allowCustomAgents: document.getElementById("orgCustomAgentsToggle").checked,
          }),
        });
        state.orgData.settings = res.settings;
        const auditRes = await apiJson("/api/org/audit-logs").catch(() => ({ logs: state.auditLogs }));
        state.auditLogs = auditRes.logs || state.auditLogs;
        renderOrganizationSection();
        UI.toast("Organization policies saved", { type: "success" });
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      }
    });
    document.getElementById("auditFilterInput").addEventListener("input", renderAuditLogsList);

    document.getElementById("usageDaysSelect").addEventListener("change", async (e) => {
      try {
        const usage = await apiJson(`/api/usage/summary?days=${encodeURIComponent(e.target.value)}`);
        renderUsageTelemetry(usage);
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      }
    });

    document.getElementById("topLogoutBtn").addEventListener("click", async () => {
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

    document.getElementById("logoutAllBtn").addEventListener("click", async () => {
      const ok = await UI.confirmDialog({
        title: "Logout From All Devices?",
        message: "This invalidates active refresh tokens across all browser sessions and devices.",
        confirmLabel: "Logout All Devices",
        danger: true,
      });
      if (!ok) return;
      try {
        await apiJson("/api/user/logout-all-devices", { method: "POST" });
        localStorage.removeItem("token");
        localStorage.removeItem("refreshToken");
        window.location.href = "login.html";
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      }
    });

    const deleteModal = document.getElementById("deleteAccountModal");
    document.getElementById("deleteAccountBtn").addEventListener("click", () => {
      document.getElementById("deleteConfirmPassword").value = "";
      deleteModal.classList.add("open");
      document.getElementById("deleteConfirmPassword").focus();
    });
    document.getElementById("cancelDeleteModalBtn").addEventListener("click", () => {
      deleteModal.classList.remove("open");
    });
    deleteModal.addEventListener("click", (e) => {
      if (e.target === deleteModal) deleteModal.classList.remove("open");
    });
    document.getElementById("confirmDeleteAccountBtn").addEventListener("click", async () => {
      const password = document.getElementById("deleteConfirmPassword").value;
      if (!password) return UI.toast("Password is required", { type: "error" });
      const btn = document.getElementById("confirmDeleteAccountBtn");
      btn.disabled = true;
      btn.classList.add("is-loading");
      try {
        await apiJson("/api/user/delete-account", {
          method: "POST",
          body: JSON.stringify({ password }),
        });
        localStorage.clear();
        window.location.href = "login.html";
      } catch (err) {
        UI.toast(err.message, { type: "error" });
      } finally {
        btn.disabled = false;
        btn.classList.remove("is-loading");
      }
    });

    window.addEventListener("beforeunload", (e) => {
      if (state.dirtyPrefs) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  populateSearchIcons();
  resolveInitialSection();
  bindEvents();
  loadAllData();
})();
