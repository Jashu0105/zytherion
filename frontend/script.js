// ============================================================================
// ZYTHERION AI — UNIFIED WORKSPACE CLIENT
// CSP-compliant interactive workspace (chat, streaming, menus, search, modals)
// ============================================================================
"use strict";

const { apiFetch, apiJson, ensureValidToken } = window.ZytherionAPI;
const UI = window.ZytherionUI;

const state = {
  experienceMode: localStorage.getItem("zytherion_exp_mode") || "personal",
  orgData: null,
  userSettings: null,
  providers: [],
  models: [],
  availableCategories: [],
  modelDefaults: {},
  agents: [],
  projects: [],
  conversations: [],
  activeConversation: null,
  messages: [],
  attachments: [],
  savedPrompts: [],
  pendingFiles: [],
  selectedProviderKey: null,
  selectedModelId: null,
  modelSelectionMode: "default", // "specific" | "default" | "auto"
  selectedAgentId: null,
  selectedProjectId: "",
  activeModelCategory: "all",
  modelSearchQuery: "",
  agentSearchQuery: "",
  promptSearchQuery: "",
  editingMessageId: null,
  inlineEditingMessageId: null,
  editingAgentId: null,
  editingProjectId: null,
  streamAbortController: null,
  searchDebounceTimer: null,
  isStreaming: false,
  auditLogs: [],
};

const dom = {
  sidebar: document.getElementById("sidebar"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  chatContainer: document.getElementById("chat-container"),
  userInput: document.getElementById("user-input"),
  sendBtn: document.getElementById("send-btn"),
  stopBtn: document.getElementById("stop-btn"),
  editingBanner: document.getElementById("editingBanner"),
  cancelEditBtn: document.getElementById("cancelEditBtn"),
  manageProjectBtn: document.getElementById("manageProjectBtn"),
  projectMenuBtn: document.getElementById("projectMenuBtn"),
  charCount: document.getElementById("char-count"),
  conversationList: document.getElementById("conversationList"),
  convSearchInput: document.getElementById("convSearchInput"),
  convSearchStatus: document.getElementById("convSearchStatus"),
  projectFilterSelect: document.getElementById("projectFilterSelect"),
  attachmentStrip: document.getElementById("attachmentStrip"),
  fileInput: document.getElementById("fileInput"),
  activeModelLabel: document.getElementById("activeModelLabel"),
  activeProviderLabel: document.getElementById("activeProviderLabel"),
  activeModelDot: document.getElementById("activeModelDot"),
  activeAgentLabel: document.getElementById("activeAgentLabel"),
  activeAgentCatLabel: document.getElementById("activeAgentCatLabel"),
  orgWorkspaceBadge: document.getElementById("orgWorkspaceBadge"),
  activeProjectPill: document.getElementById("activeProjectPill"),
};

function showToast(msg, type = "info", opts = {}) {
  if (type !== "error" && state.userSettings?.notifications === false) {
    return null;
  }
  return UI.toast(msg, { type, ...opts });
}

function canManageProviders() {
  return Boolean(state.orgData?.permissions?.canManageProviders);
}

function applyWorkspaceAdminVisibility() {
  const allowed = canManageProviders();
  document.querySelectorAll('[data-admin-only="true"]').forEach((el) => {
    if (allowed) {
      el.hidden = false;
    } else {
      el.remove();
    }
  });
  const fullSettingsLink = document.getElementById("consoleFullSettingsLink");
  if (fullSettingsLink) {
    fullSettingsLink.href = allowed ? "settings.html#providers" : "settings.html#ai-models";
  }
  const activeTab = document.querySelector("#consoleTabs .cat-tab.active")?.dataset.tab;
  if (!activeTab || (activeTab === "providers" && !allowed)) {
    switchConsoleTab(allowed ? "providers" : "models");
  }
}

function escapeHtml(str) {
  return UI.escapeHtml(str);
}

function formatMarkdown(rawText) {
  let html = escapeHtml(rawText || "");
  const codeBlocks = [];

  // Extract fenced code blocks into tokens first so markdown rules don't touch code
  html = html.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const cleanLang = (lang || "code").trim();
    const trimmedCode = code.replace(/\n$/, "");
    codeBlocks.push(
      `<div class="z-code-block"><div class="z-code-header"><span class="z-code-lang">${escapeHtml(
        cleanLang
      )}</span><button type="button" class="z-code-copy-btn" data-copy-code>${UI.iconSvg(
        "copy",
        13
      )}<span data-copy-label>Copy code</span></button></div><pre><code>${trimmedCode}</code></pre></div>`
    );
    return `@@Z_CODE_BLOCK_${idx}@@`;
  });

  // Safe HTTP/HTTPS markdown links
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  });
  // Inline code
  html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // Bold & italic
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  // Headings & blockquotes & bullets
  html = html.replace(/^### (.+)$/gm, "<h4>$1</h4>");
  html = html.replace(/^## (.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>");
  html = html.replace(/^- (.+)$/gm, "• $1");
  html = html.replace(/\n/g, "<br>");

  codeBlocks.forEach((block, idx) => {
    html = html.replace(`@@Z_CODE_BLOCK_${idx}@@`, block);
  });
  return html;
}

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add("open");
  const focusTarget = el.querySelector("input:not([hidden]), select, button");
  if (focusTarget) setTimeout(() => focusTarget.focus(), 20);
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove("open");
}
window.closeModal = closeModal;

/* ================= INITIALIZATION ================= */
document.addEventListener("DOMContentLoaded", async () => {
  const token = await ensureValidToken();
  if (!token) {
    window.location.href = "login.html";
    return;
  }

  initStaticIcons();
  initAdjustableSidebar();
  bindEvents();
  await bootstrapWorkspace();
});

function initAdjustableSidebar() {
  const sidebar = dom.sidebar;
  const resizer = document.getElementById("sidebarResizer");
  const toggleBtn = document.getElementById("toggleSidebarDesktopBtn");
  if (!sidebar) return;

  const WIDTH_KEY = "zytherion_sidebar_width";
  const COLLAPSE_KEY = "zytherion_sidebar_collapsed";
  const MIN_W = 200;
  const MAX_W = 440;
  const DEFAULT_W = 264;

  const applyWidth = (px, persist = false) => {
    const clamped = Math.min(Math.max(Math.round(px), MIN_W), MAX_W);
    document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
    if (resizer) resizer.setAttribute("aria-valuenow", String(clamped));
    if (persist) localStorage.setItem(WIDTH_KEY, String(clamped));
  };

  const applyCollapsed = (collapsed, persist = false) => {
    sidebar.classList.toggle("is-collapsed", Boolean(collapsed));
    if (toggleBtn) toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    if (persist) localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  };

  const savedWidth = Number(localStorage.getItem(WIDTH_KEY));
  if (Number.isFinite(savedWidth) && savedWidth >= MIN_W && savedWidth <= MAX_W) {
    applyWidth(savedWidth, false);
  }
  if (localStorage.getItem(COLLAPSE_KEY) === "1" && window.innerWidth > 820) {
    applyCollapsed(true, false);
  }

  toggleBtn?.addEventListener("click", () => {
    const next = !sidebar.classList.contains("is-collapsed");
    applyCollapsed(next, true);
  });

  if (resizer) {
    let dragging = false;
    const onMove = (ev) => {
      if (!dragging) return;
      const clientX = ev.touches ? ev.touches[0].clientX : ev.clientX;
      applyWidth(clientX, false);
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      sidebar.classList.remove("is-resizing");
      resizer.classList.remove("is-dragging");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const current = parseInt(getComputedStyle(sidebar).width, 10) || DEFAULT_W;
      applyWidth(current, true);
    };
    resizer.addEventListener("mousedown", (ev) => {
      if (window.innerWidth <= 820 || sidebar.classList.contains("is-collapsed")) return;
      ev.preventDefault();
      dragging = true;
      sidebar.classList.add("is-resizing");
      resizer.classList.add("is-dragging");
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
    resizer.addEventListener("dblclick", () => applyWidth(DEFAULT_W, true));
    resizer.addEventListener("keydown", (ev) => {
      const current = parseInt(getComputedStyle(sidebar).width, 10) || DEFAULT_W;
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        applyWidth(current - 16, true);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        applyWidth(current + 16, true);
      }
    });
  }
}

function initStaticIcons() {
  ["sidebarSearchIcon", "modelSearchIcon", "agentSearchIcon"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = UI.iconSvg("search", 14);
  });
  document.querySelectorAll("[data-ui-icon]").forEach((el) => {
    el.innerHTML = UI.iconSvg(el.dataset.uiIcon, 15);
  });
  if (dom.projectMenuBtn) dom.projectMenuBtn.innerHTML = UI.iconSvg("more", 15);
  UI.wireSearchFields(document);
}

function openSidebar() {
  dom.sidebar?.classList.add("open");
  dom.sidebarBackdrop?.classList.add("open");
}

function closeSidebar() {
  dom.sidebar?.classList.remove("open");
  dom.sidebarBackdrop?.classList.remove("open");
}

function setEditingMessage(messageId, content) {
  state.editingMessageId = messageId;
  dom.userInput.value = content || "";
  dom.userInput.dispatchEvent(new Event("input"));
  dom.editingBanner?.classList.add("open");
  dom.userInput.focus();
}

function clearEditingState() {
  state.editingMessageId = null;
  dom.editingBanner?.classList.remove("open");
}

function bindEvents() {
  document.getElementById("openSidebarBtn")?.addEventListener("click", openSidebar);
  document.getElementById("closeSidebarBtn")?.addEventListener("click", closeSidebar);
  dom.sidebarBackdrop?.addEventListener("click", closeSidebar);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeSidebar();
      UI.closeContextMenu();
      document.querySelectorAll(".modal-backdrop.open").forEach((m) => m.classList.remove("open"));
    }
  });

  dom.cancelEditBtn?.addEventListener("click", () => {
    clearEditingState();
    dom.userInput.value = "";
    dom.userInput.dispatchEvent(new Event("input"));
  });

  document.getElementById("expPersonalBtn")?.addEventListener("click", () => setExperienceMode("personal"));
  document.getElementById("expBusinessBtn")?.addEventListener("click", () => setExperienceMode("business"));

  document.getElementById("newChatBtn")?.addEventListener("click", () => startNewConversation());
  dom.convSearchInput?.addEventListener("input", () => {
    clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = setTimeout(() => {
      loadConversations(false).catch((err) => showToast(err.message, "error"));
    }, 220);
  });

  dom.projectFilterSelect?.addEventListener("change", (e) => {
    state.selectedProjectId = e.target.value;
    updateManageProjectButton();
    loadConversations(false).catch((err) => showToast(err.message, "error"));
    updateProjectPill();
  });

  dom.projectMenuBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const selectedProj = state.projects.find((p) => p.id === state.selectedProjectId);
    UI.openContextMenu({
      anchorEl: e.currentTarget,
      items: [
        {
          label: "New Project",
          icon: "plus",
          onSelect: () => openProjectModal(null),
        },
        selectedProj ? { separator: true } : null,
        selectedProj
          ? {
              label: `Edit '${selectedProj.name}'`,
              icon: "edit",
              onSelect: () => openProjectModal(selectedProj),
            }
          : null,
        selectedProj
          ? {
              label: `Duplicate '${selectedProj.name}'`,
              icon: "duplicate",
              onSelect: () => duplicateProject(selectedProj),
            }
          : null,
        selectedProj
          ? {
              label: `Delete '${selectedProj.name}'`,
              icon: "trash",
              danger: true,
              onSelect: () => confirmAndDeleteProject(selectedProj),
            }
          : null,
      ],
    });
  });

  // Auto-resize & multiline-safe input
  dom.userInput.addEventListener("input", () => {
    dom.userInput.style.height = "auto";
    dom.userInput.style.height = Math.min(dom.userInput.scrollHeight, 220) + "px";
    if (dom.charCount) dom.charCount.textContent = `${dom.userInput.value.length}/12000`;
  });

  dom.userInput.addEventListener("paste", (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const fileItems = items.filter((it) => it.kind === "file");
    if (fileItems.length) {
      const files = fileItems.map((it) => it.getAsFile()).filter(Boolean);
      if (files.length) {
        queuePendingFiles(files);
      }
    }
  });

  dom.userInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  dom.sendBtn.addEventListener("click", sendChatMessage);
  dom.stopBtn?.addEventListener("click", () => {
    if (state.streamAbortController) {
      state.streamAbortController.abort();
    }
  });

  document.getElementById("attachFileBtn")?.addEventListener("click", () => dom.fileInput.click());
  dom.fileInput.addEventListener("change", handleFileSelection);

  // Code-block copy delegation inside chat viewport
  dom.chatContainer.addEventListener("click", (e) => {
    const copyCodeBtn = e.target.closest("[data-copy-code]");
    if (!copyCodeBtn) return;
    const block = copyCodeBtn.closest(".z-code-block");
    const codeText = block?.querySelector("pre code")?.textContent || "";
    UI.copyText(codeText, copyCodeBtn, "Code snippet copied");
  });

  document.getElementById("openModelModalBtn").addEventListener("click", () => {
    renderModelModal();
    openModal("modelModal");
  });
  document.getElementById("modelSearchInput")?.addEventListener("input", (e) => {
    state.modelSearchQuery = e.target.value;
    renderModelModal();
  });
  document.getElementById("useAutoModelBtn").addEventListener("click", () => {
    state.modelSelectionMode = "auto";
    state.selectedModelId = "auto";
    state.selectedProviderKey = null;
    syncActiveSelectionsToConversation();
    updateTopBarPills();
    closeModal("modelModal");
    showToast("Switched to Automatic Model Selection", "success");
  });
  document.getElementById("setAutoDefaultBtn").addEventListener("click", async () => {
    await setDefaultModelPreference({ autoMode: true });
    closeModal("modelModal");
  });

  document.getElementById("openAgentModalBtn").addEventListener("click", () => {
    renderAgentModal();
    openModal("agentModal");
  });
  document.getElementById("agentSearchInput")?.addEventListener("input", (e) => {
    state.agentSearchQuery = e.target.value;
    renderAgentModal();
  });
  document.getElementById("toggleAgentBuilderBtn").addEventListener("click", () => {
    const form = document.getElementById("agentBuilderForm");
    if (form.hidden) {
      openAgentBuilderForCreate();
    } else {
      form.hidden = true;
      state.editingAgentId = null;
    }
  });
  document.getElementById("cancelAgentBuilderBtn").addEventListener("click", () => {
    document.getElementById("agentBuilderForm").hidden = true;
    state.editingAgentId = null;
  });
  document.getElementById("saveCustomAgentBtn").addEventListener("click", saveCustomAgentForm);

  document.getElementById("openConsoleBtn")?.addEventListener("click", async () => {
    openModal("consoleModal");
    await loadConsoleData();
  });

  document.querySelectorAll("#consoleTabs .cat-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchConsoleTab(btn.dataset.tab));
  });

  document.getElementById("openContextModalBtn")?.addEventListener("click", () => {
    populateContextModal();
    openModal("contextModal");
  });
  document.getElementById("ctxHistoryRange")?.addEventListener("input", (e) => {
    const valEl = document.getElementById("ctxHistoryVal");
    if (valEl) valEl.textContent = e.target.value;
  });
  document.getElementById("ctxTempRange")?.addEventListener("input", (e) => {
    const valEl = document.getElementById("ctxTempVal");
    if (valEl) valEl.textContent = e.target.value;
  });
  document.getElementById("saveContextSettingsBtn")?.addEventListener("click", saveContextSettings);

  document.getElementById("newProjectBtn")?.addEventListener("click", () => openProjectModal(null));
  dom.manageProjectBtn?.addEventListener("click", () => {
    const proj = state.projects.find((p) => p.id === state.selectedProjectId);
    if (proj) openProjectModal(proj);
  });
  document.getElementById("saveProjectBtn")?.addEventListener("click", saveProjectForm);
  document.getElementById("deleteProjectBtn")?.addEventListener("click", () => {
    const proj = state.projects.find((p) => p.id === state.editingProjectId);
    if (proj) confirmAndDeleteProject(proj);
  });
  document.getElementById("duplicateProjectBtn")?.addEventListener("click", () => {
    const proj = state.projects.find((p) => p.id === state.editingProjectId);
    if (proj) duplicateProject(proj);
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.getElementById("exportJsonBtn")?.addEventListener("click", exportAsJSON);
  document.getElementById("exportTxtBtn")?.addEventListener("click", exportAsTXT);
  document.getElementById("exportPdfBtn")?.addEventListener("click", exportAsPDF);

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.remove("open");
    });
  });
}

async function bootstrapWorkspace() {
  try {
    const [orgRes, settingsRes, modelRes, agentRes] = await Promise.all([
      apiJson("/api/org"),
      apiJson("/api/user/settings"),
      apiJson("/api/models"),
      apiJson("/api/agents"),
    ]);

    state.orgData = orgRes;
    state.userSettings = settingsRes.settings || {};
    state.projects = orgRes.projects || [];
    state.providers = [];
    if (orgRes?.permissions?.canManageProviders) {
      const provRes = await apiJson("/api/providers");
      state.providers = provRes.providers || [];
    }
    state.models = modelRes.models || [];
    state.availableCategories = modelRes.availableCategories || [];
    state.modelDefaults = modelRes.defaults || {};
    state.agents = agentRes.agents || [];
    state.savedPrompts = [];

    applyWorkspaceAdminVisibility();

    if (state.modelDefaults.autoModelSelection) {
      state.modelSelectionMode = "auto";
      state.selectedModelId = "auto";
    } else if (state.modelDefaults.userDefaultModelId) {
      state.modelSelectionMode = "specific";
      state.selectedProviderKey = state.modelDefaults.userDefaultProviderKey;
      state.selectedModelId = state.modelDefaults.userDefaultModelId;
    } else {
      const def =
        state.models.find((m) => m.availabilityStatus === "available" && m.isDefault) ||
        state.models.find((m) => m.availabilityStatus === "available") ||
        state.models[0];
      if (def) {
        state.selectedProviderKey = def.providerKey;
        state.selectedModelId = def.modelIdentifier;
        state.modelSelectionMode = "specific";
      }
    }

    const coreAgent = state.agents.find((a) => a.slug === "zytherion-core") || state.agents[0];
    if (coreAgent) state.selectedAgentId = coreAgent.id;

    updateExperienceButtons();
    renderProjectDropdowns();
    updateTopBarPills();

    const params = new URLSearchParams(window.location.search);
    const deepConvId = params.get("convId");
    const deepPrompt = params.get("prompt");
    if (deepConvId) {
      await loadConversations(false);
      try {
        await selectConversation(deepConvId);
      } catch {
        showToast("Requested conversation could not be found in this workspace.", "error");
        if (state.conversations.length > 0) await selectConversation(state.conversations[0].id);
        else renderChatViewport();
      }
    } else if (deepPrompt) {
      await loadConversations(false);
      state.activeConversation = null;
      state.messages = [];
      renderChatViewport();
      dom.userInput.value = deepPrompt;
      dom.userInput.dispatchEvent(new Event("input"));
      dom.userInput.focus();
    } else {
      await loadConversations(true);
    }
  } catch (err) {
    console.error("Bootstrap error:", err);
    showToast(err.message || "Failed to initialize workspace", "error");
  }
}

/* ================= EXPERIENCE & PROJECTS ================= */
function updateExperienceButtons() {
  document.getElementById("expPersonalBtn")?.classList.toggle("active", state.experienceMode === "personal");
  document.getElementById("expBusinessBtn")?.classList.toggle("active", state.experienceMode === "business");
  const orgName = state.orgData?.organization?.name || "Zytherion Technologies";
  if (dom.orgWorkspaceBadge) {
    dom.orgWorkspaceBadge.textContent = orgName;
  }
}

async function setExperienceMode(mode) {
  state.experienceMode = mode;
  localStorage.setItem("zytherion_exp_mode", mode);
  state.selectedProjectId = "";
  updateExperienceButtons();
  renderProjectDropdowns();
  updateManageProjectButton();
  updateProjectPill();
  await loadConversations(true);
  apiJson("/api/user/settings", {
    method: "POST",
    body: JSON.stringify({ experienceMode: mode }),
  }).catch(() => {});
}

function renderProjectDropdowns() {
  const optionsHtml =
    `<option value="">All Projects</option>` +
    state.projects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join("");
  dom.projectFilterSelect.innerHTML = optionsHtml;
  dom.projectFilterSelect.value = state.selectedProjectId;

  const ctxSelect = document.getElementById("ctxProjectSelect");
  if (ctxSelect) {
    ctxSelect.innerHTML =
      `<option value="">No Project</option>` +
      state.projects
        .map((p) => `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.experienceMode)}] ${escapeHtml(p.name)}</option>`)
        .join("");
  }
}

function updateManageProjectButton() {
  if (!dom.manageProjectBtn) return;
  dom.manageProjectBtn.hidden = !state.selectedProjectId;
}

function updateProjectPill() {
  const proj = state.projects.find((p) => p.id === (state.activeConversation?.projectId || state.selectedProjectId));
  if (proj) {
    dom.activeProjectPill.hidden = false;
    dom.activeProjectPill.textContent = `Project: ${proj.name}`;
  } else {
    dom.activeProjectPill.hidden = true;
  }
}

function openProjectModal(project = null) {
  state.editingProjectId = project ? project.id : null;
  document.getElementById("projectModalTitle").textContent = project
    ? "Edit Workspace Project"
    : "Create Workspace Project";
  document.getElementById("projNameInput").value = project?.name || "";
  document.getElementById("projModeSelect").value = project?.experienceMode || state.experienceMode;
  document.getElementById("projModeSelect").disabled = Boolean(project);
  document.getElementById("projDescInput").value = project?.description || "";
  document.getElementById("projInstrInput").value = project?.instructions || "";
  document.getElementById("projNotesInput").value = project?.sharedKnowledgeNotes || "";
  document.getElementById("saveProjectBtn").textContent = project ? "Save Changes" : "Create Project";
  document.getElementById("deleteProjectBtn").hidden = !project;
  document.getElementById("duplicateProjectBtn").hidden = !project;
  openModal("projectModal");
}

async function saveProjectForm() {
  const name = document.getElementById("projNameInput").value.trim();
  const experienceMode = document.getElementById("projModeSelect").value;
  const description = document.getElementById("projDescInput").value.trim();
  const instructions = document.getElementById("projInstrInput").value.trim();
  const sharedKnowledgeNotes = document.getElementById("projNotesInput").value.trim();
  if (!name) {
    document.getElementById("projNameInput").classList.add("is-error");
    return showToast("Project name is required", "error");
  }
  document.getElementById("projNameInput").classList.remove("is-error");

  try {
    if (state.editingProjectId) {
      const res = await apiJson(`/api/projects/${state.editingProjectId}`, {
        method: "PUT",
        body: JSON.stringify({ name, description, instructions, sharedKnowledgeNotes }),
      });
      const idx = state.projects.findIndex((p) => p.id === state.editingProjectId);
      if (idx !== -1) state.projects[idx] = res.project;
      showToast(`Updated project '${res.project.name}'`, "success");
    } else {
      const res = await apiJson("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name, experienceMode, description, instructions, sharedKnowledgeNotes }),
      });
      state.projects.unshift(res.project);
      showToast(`Created project '${res.project.name}'`, "success");
    }
    state.editingProjectId = null;
    renderProjectDropdowns();
    updateProjectPill();
    updateManageProjectButton();
    closeModal("projectModal");
  } catch (err) {
    showToast(err.message || "Failed to save project", "error");
  }
}

async function duplicateProject(proj) {
  if (!proj) return;
  try {
    const res = await apiJson("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        name: `Copy of ${proj.name}`.slice(0, 80),
        experienceMode: proj.experienceMode || state.experienceMode,
        description: proj.description || "",
        instructions: proj.instructions || "",
        sharedKnowledgeNotes: proj.sharedKnowledgeNotes || "",
      }),
    });
    state.projects.unshift(res.project);
    renderProjectDropdowns();
    closeModal("projectModal");
    showToast(`Duplicated project '${res.project.name}'`, "success");
  } catch (err) {
    showToast(err.message || "Failed to duplicate project", "error");
  }
}

async function confirmAndDeleteProject(proj) {
  if (!proj) return;
  const confirmed = await UI.confirmDialog({
    title: `Delete Project '${proj.name}'?`,
    message: "Existing conversations in this project will be preserved and unassigned cleanly.",
    confirmLabel: "Delete Project",
    danger: true,
  });
  if (!confirmed) return;

  try {
    await apiJson(`/api/projects/${proj.id}`, { method: "DELETE" });
    state.projects = state.projects.filter((p) => p.id !== proj.id);
    if (state.selectedProjectId === proj.id) state.selectedProjectId = "";
    state.editingProjectId = null;
    renderProjectDropdowns();
    updateManageProjectButton();
    updateProjectPill();
    closeModal("projectModal");
    await loadConversations(false);
    showToast(`Deleted project '${proj.name}'`, "success");
  } catch (err) {
    showToast(err.message || "Failed to delete project", "error");
  }
}

/* ================= CONVERSATION MANAGEMENT ================= */
async function loadConversations(selectFirst = false) {
  dom.conversationList.innerHTML = `<div class="z-skeleton" style="margin:8px;"></div><div class="z-skeleton" style="margin:4px 8px; width:75%;"></div>`;
  try {
    const rawQ = dom.convSearchInput?.value.trim() || "";
    const q = encodeURIComponent(rawQ);
    const proj = encodeURIComponent(state.selectedProjectId || "");
    const url = `/api/conversations?projectId=${proj}&q=${q}`;
    const data = await apiJson(url);
    state.conversations = data.conversations || [];

    if (dom.convSearchStatus) {
      dom.convSearchStatus.textContent = rawQ
        ? `${state.conversations.length} match${state.conversations.length === 1 ? "" : "es"} for "${rawQ}"`
        : "";
    }

    renderConversationList(rawQ);

    if (selectFirst) {
      if (state.conversations.length > 0) {
        await selectConversation(state.conversations[0].id);
      } else {
        state.activeConversation = null;
        state.messages = [];
        state.attachments = [];
        renderChatViewport();
      }
    }
  } catch (err) {
    dom.conversationList.innerHTML = `<div class="z-empty">Failed to load conversations.</div>`;
    showToast(err.message || "Failed to load conversations", "error");
  }
}

function renderConversationList(searchQuery = "") {
  dom.conversationList.innerHTML = "";
  if (state.conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "z-empty";
    empty.innerHTML = searchQuery
      ? `<div class="z-empty-title">No matching conversations</div><div>No titles or messages match "${escapeHtml(
          searchQuery
        )}".</div><button type="button" class="z-btn z-btn-sm" id="clearEmptyConvSearchBtn">Clear Search</button>`
      : `<div class="z-empty-title">No conversations yet</div><div>Start a new conversation with the + control above.</div>`;
    dom.conversationList.appendChild(empty);
    document.getElementById("clearEmptyConvSearchBtn")?.addEventListener("click", () => {
      dom.convSearchInput.value = "";
      dom.convSearchInput.dispatchEvent(new Event("input"));
    });
    return;
  }

  for (const conv of state.conversations) {
    const isActive = state.activeConversation?.id === conv.id;
    const item = document.createElement("div");
    item.className = `conv-item ${isActive ? "active" : ""}`;
    item.setAttribute("role", "listitem");

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "conv-main-btn";
    mainBtn.innerHTML = `${conv.pinned ? `<span class="conv-pin-icon">${UI.iconSvg("pin", 13)}</span>` : ""}<span class="conv-title">${UI.highlightHtml(
      conv.title,
      searchQuery
    )}</span>`;
    mainBtn.addEventListener("click", () => {
      selectConversation(conv.id).catch((err) => showToast(err.message, "error"));
      closeSidebar();
    });

    const actions = document.createElement("span");
    actions.className = "conv-actions";

    const menuBtn = document.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "z-icon-btn sm";
    menuBtn.setAttribute("aria-label", `Actions for ${conv.title}`);
    menuBtn.setAttribute("aria-haspopup", "menu");
    menuBtn.setAttribute("aria-expanded", "false");
    menuBtn.innerHTML = UI.iconSvg("more", 14);
    const openMenuForConv = (anchorEl, coords = null) => {
      UI.openContextMenu({
        anchorEl,
        x: coords?.x ?? null,
        y: coords?.y ?? null,
        items: [
          {
            label: conv.pinned ? "Unpin Conversation" : "Pin to Top",
            icon: "pin",
            onSelect: () => togglePinConversation(conv),
          },
          {
            label: "Rename",
            icon: "edit",
            onSelect: () => renameConversation(conv),
          },
          {
            label: "Clone Setup (New Chat)",
            icon: "duplicate",
            onSelect: () => duplicateConversationSetup(conv),
          },
          {
            label: "Copy Title",
            icon: "copy",
            onSelect: () => UI.copyText(conv.title || "", null, "Conversation title copied"),
          },
          { separator: true },
          {
            label: "Archive",
            icon: "archive",
            onSelect: () => archiveConversationWithUndo(conv),
          },
          {
            label: "Delete Permanently",
            icon: "trash",
            danger: true,
            onSelect: () => deleteConversation(conv),
          },
        ],
      });
    };

    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openMenuForConv(e.currentTarget);
    });
    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openMenuForConv(null, { x: e.clientX, y: e.clientY });
    });

    actions.appendChild(menuBtn);
    item.appendChild(mainBtn);
    item.appendChild(actions);
    dom.conversationList.appendChild(item);
  }
}

async function startNewConversation() {
  state.activeConversation = null;
  state.messages = [];
  state.attachments = [];
  state.pendingFiles = [];
  state.inlineEditingMessageId = null;
  clearEditingState();
  renderAttachmentStrip();
  renderConversationList(dom.convSearchInput?.value.trim() || "");
  renderChatViewport();
  closeSidebar();
  dom.userInput.focus();
}

async function selectConversation(convId) {
  clearEditingState();
  state.inlineEditingMessageId = null;
  const data = await apiJson(`/api/conversations/${convId}`);
  state.activeConversation = data.conversation;
  state.messages = data.messages || [];
  state.attachments = data.attachments || [];

  if (data.conversation.experienceMode && data.conversation.experienceMode !== state.experienceMode) {
    state.experienceMode = data.conversation.experienceMode;
    localStorage.setItem("zytherion_exp_mode", state.experienceMode);
    updateExperienceButtons();
    renderProjectDropdowns();
  }

  if (data.conversation.selectedAgentId) {
    state.selectedAgentId = data.conversation.selectedAgentId;
  }
  if (data.conversation.modelSelectionMode === "auto") {
    state.modelSelectionMode = "auto";
    state.selectedModelId = "auto";
    state.selectedProviderKey = null;
  } else if (data.conversation.selectedModelId) {
    state.modelSelectionMode = "specific";
    state.selectedProviderKey = data.conversation.selectedProviderKey;
    state.selectedModelId = data.conversation.selectedModelId;
  }

  updateTopBarPills();
  updateProjectPill();
  renderConversationList(dom.convSearchInput?.value.trim() || "");
  renderChatViewport();
}

async function togglePinConversation(conv) {
  try {
    const res = await apiJson(`/api/conversations/${conv.id}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned: !conv.pinned }),
    });
    if (state.activeConversation?.id === conv.id) {
      state.activeConversation = res.conversation;
    }
    await loadConversations(false);
    showToast(!conv.pinned ? "Conversation pinned" : "Conversation unpinned", "success");
  } catch (err) {
    showToast(err.message || "Failed to update pin status", "error");
  }
}

async function renameConversation(conv) {
  const nextTitle = await UI.promptDialog({
    title: "Rename Conversation",
    label: "Conversation Title",
    initialValue: conv.title,
    placeholder: "Enter conversation title...",
    confirmLabel: "Save Title",
  });
  if (!nextTitle) return;

  try {
    const res = await apiJson(`/api/conversations/${conv.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: nextTitle }),
    });
    if (state.activeConversation?.id === conv.id) {
      state.activeConversation = res.conversation;
    }
    await loadConversations(false);
    showToast("Conversation renamed", "success");
  } catch (err) {
    showToast(err.message || "Failed to rename conversation", "error");
  }
}

async function duplicateConversationSetup(conv) {
  try {
    const res = await apiJson("/api/conversations", {
      method: "POST",
      body: JSON.stringify({
        title: `Copy of ${conv.title || "Conversation"}`.slice(0, 120),
        experienceMode: conv.experienceMode || state.experienceMode,
        projectId: conv.projectId || null,
        selectedProviderKey: conv.selectedProviderKey || state.selectedProviderKey,
        selectedModelId: conv.selectedModelId || state.selectedModelId,
        modelSelectionMode: conv.modelSelectionMode || state.modelSelectionMode,
        selectedAgentId: conv.selectedAgentId || state.selectedAgentId,
        contextSettings: conv.contextSettings || {},
      }),
    });
    await loadConversations(false);
    await selectConversation(res.conversation.id);
    showToast(`Created chat setup copy '${res.conversation.title}'`, "success");
  } catch (err) {
    showToast(err.message || "Failed to clone conversation setup", "error");
  }
}

async function archiveConversationWithUndo(conv) {
  try {
    await apiJson(`/api/conversations/${conv.id}`, {
      method: "PATCH",
      body: JSON.stringify({ archived: true }),
    });
    const wasActive = state.activeConversation?.id === conv.id;
    if (wasActive) {
      state.activeConversation = null;
      state.messages = [];
      clearEditingState();
    }
    await loadConversations(wasActive);

    UI.toast(`Archived "${conv.title}"`, {
      type: "info",
      duration: 6000,
      actionLabel: "Undo",
      onAction: async () => {
        await apiJson(`/api/conversations/${conv.id}`, {
          method: "PATCH",
          body: JSON.stringify({ archived: false }),
        });
        await loadConversations(false);
        await selectConversation(conv.id);
        UI.toast("Archive undone", { type: "success" });
      },
    });
  } catch (err) {
    showToast(err.message || "Failed to archive conversation", "error");
  }
}

async function deleteConversation(conv) {
  const confirmed = await UI.confirmDialog({
    title: `Delete "${conv.title}" Permanently?`,
    message: "This permanently removes the conversation, all its messages, and attached files.",
    confirmLabel: "Delete Permanently",
    danger: true,
  });
  if (!confirmed) return;

  try {
    await apiJson(`/api/conversations/${conv.id}`, { method: "DELETE" });
    if (state.activeConversation?.id === conv.id) {
      state.activeConversation = null;
      state.messages = [];
      state.attachments = [];
      clearEditingState();
    }
    await loadConversations(true);
    showToast("Conversation deleted permanently", "success");
  } catch (err) {
    showToast(err.message || "Failed to delete conversation", "error");
  }
}

async function syncActiveSelectionsToConversation() {
  if (!state.activeConversation) return;
  await apiJson(`/api/conversations/${state.activeConversation.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      selectedProviderKey: state.selectedProviderKey,
      selectedModelId: state.selectedModelId,
      modelSelectionMode: state.modelSelectionMode,
      selectedAgentId: state.selectedAgentId,
    }),
  }).catch(() => {});
}

/* ================= TOP BAR PILLS & VIEWPORT RENDERING ================= */
function updateTopBarPills() {
  if (state.modelSelectionMode === "auto" || state.selectedModelId === "auto") {
    dom.activeModelLabel.textContent = "Auto Model Routing";
    dom.activeProviderLabel.textContent = "Selects optimal available model";
    dom.activeModelDot.className = "status-dot";
  } else {
    const model =
      state.models.find(
        (m) =>
          m.modelIdentifier === state.selectedModelId &&
          (!state.selectedProviderKey || m.providerKey === state.selectedProviderKey)
      ) || state.models[0];
    if (model) {
      dom.activeModelLabel.textContent = model.displayName;
      dom.activeProviderLabel.textContent = canManageProviders()
        ? `${model.providerName} • ${model.availabilityStatus}`
        : model.availabilityStatus === "available" || model.availabilityStatus === "unverified"
        ? "Ready"
        : "Unavailable";
      dom.activeModelDot.className = `status-dot ${
        model.availabilityStatus === "available"
          ? ""
          : model.availabilityStatus === "unverified"
          ? "warning"
          : "unavailable"
      }`;
    } else {
      dom.activeModelLabel.textContent = "No model configured";
      dom.activeProviderLabel.textContent = canManageProviders()
        ? "Configure a provider"
        : "Select an available model";
      dom.activeModelDot.className = "status-dot unavailable";
    }
  }

  const agent = state.agents.find((a) => a.id === state.selectedAgentId) || state.agents[0];
  if (agent) {
    dom.activeAgentLabel.textContent = agent.name;
    dom.activeAgentCatLabel.textContent = `${agent.category} • ${agent.isBuiltIn ? "Core Agent" : "Custom Agent"}`;
  }
}

function renderChatViewport() {
  dom.chatContainer.innerHTML = "";
  if (!state.messages.length) {
    const agent = state.agents.find((a) => a.id === state.selectedAgentId) || state.agents[0];
    const orgName = state.orgData?.organization?.name || "Zytherion Technologies";

    const starters = [
      { title: "Public APIs Discovery", prompt: "Search the integrated public-apis directory for free HTTPS APIs with CORS enabled for geocoding or developer tooling." },
      { title: "Code & Architecture", prompt: "Write a clean TypeScript async retry helper with exponential backoff and jitter." },
      { title: "Research & Synthesis", prompt: "Compare direct provider APIs vs unified routing gateways for latency and fallback resilience." },
    ];

    const hero = document.createElement("div");
    hero.className = "empty-hero";
    hero.innerHTML = `
      <h2>${escapeHtml(orgName)}</h2>
      <p>Active Agent: <strong>${escapeHtml(agent?.name || "Zytherion Core")}</strong> — ${escapeHtml(
      agent?.description || "Multi-provider AI assistant."
    )}</p>
      <div class="starter-grid">
        ${starters
          .map(
            (s) => `
          <button type="button" class="starter-card" data-prompt="${escapeHtml(s.prompt)}">
            <h4>${escapeHtml(s.title)}</h4>
            <span>${escapeHtml(s.prompt)}</span>
          </button>`
          )
          .join("")}
      </div>
    `;
    hero.querySelectorAll(".starter-card").forEach((card) => {
      card.addEventListener("click", () => {
        dom.userInput.value = card.dataset.prompt;
        dom.userInput.dispatchEvent(new Event("input"));
        dom.userInput.focus();
      });
    });
    dom.chatContainer.appendChild(hero);
    return;
  }

  state.messages.forEach((msg, index) => {
    const isLatest = index === state.messages.length - 1;
    appendMessageElement(msg, { isLatest });
  });
  dom.chatContainer.scrollTop = dom.chatContainer.scrollHeight;
}

function appendMessageElement(msg, { isLatest = false } = {}) {
  const row = document.createElement("div");
  row.className = `message-row ${msg.role} ${isLatest ? "is-latest" : ""}`;
  if (msg.id) row.dataset.messageId = msg.id;

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";

  if (msg.role === "assistant") {
    const header = document.createElement("div");
    header.className = "msg-meta-header";
    header.innerHTML = `
      <span class="z-badge">${escapeHtml(msg.agentName || "Zytherion")}</span>
      <span class="z-badge available">${escapeHtml(msg.providerKey || "provider")} / ${escapeHtml(msg.modelId || "model")}</span>
    `;
    bubble.appendChild(header);

    if (msg.fallbackUsed) {
      const fb = document.createElement("div");
      fb.className = "fallback-banner";
      fb.textContent = `Fallback active: Requested '${msg.requestedModelId}' failed (${
        msg.fallbackReason || "recoverable error"
      }). Answered by '${msg.modelId}'.`;
      bubble.appendChild(fb);
    }

    if (msg.executionSummary?.plan?.length || msg.executionSummary?.toolsUsed?.length) {
      const details = document.createElement("details");
      details.className = "execution-box";
      const toolCount = msg.executionSummary.toolsUsed?.length || 0;
      details.innerHTML = `
        <summary>Execution Plan &amp; Activity (${msg.executionSummary.plan?.length || 0} steps, ${toolCount} tool call${
        toolCount === 1 ? "" : "s"
      } • ${msg.executionSummary.durationMs || 0}ms)</summary>
        <div class="execution-list">
          ${(msg.executionSummary.plan || []).map((s, i) => `<div>${i + 1}. ${escapeHtml(s)}</div>`).join("")}
          ${(msg.executionSummary.toolsUsed || [])
            .map((t) => `<div>• Tool <strong>${escapeHtml(t.tool)}</strong> [${escapeHtml(t.status)}]: ${escapeHtml(t.detail)}</div>`)
            .join("")}
        </div>
      `;
      bubble.appendChild(details);
    }
  } else if (msg.attachments?.length) {
    const attMeta = document.createElement("div");
    attMeta.className = "msg-meta-header";
    attMeta.innerHTML = msg.attachments.map((a) => `<span class="z-badge">${UI.iconSvg("paperclip", 12)} ${escapeHtml(a.filename)}</span>`).join("");
    bubble.appendChild(attMeta);
  }

  const contentDiv = document.createElement("div");
  contentDiv.className = "msg-content";
  contentDiv.innerHTML =
    msg.role === "assistant"
      ? formatMarkdown(msg.content)
      : escapeHtml(msg.content).replace(/\n/g, "<br>");
  bubble.appendChild(contentDiv);

  const actions = document.createElement("div");
  actions.className = "msg-actions";

  const copyMsgAction = (trigger) => UI.copyText(msg.content || "", trigger, "Message copied");

  if (msg.role === "assistant") {
    const u = msg.usage || {};
    const usageText =
      u.tokenSource === "provider_reported"
        ? `Measured: ${u.inputTokens ?? "?"} in / ${u.outputTokens ?? "?"} out${
            u.estimatedCostUsd != null ? ` • Est. $${u.estimatedCostUsd.toFixed(6)}` : ""
          }${u.latencyMs ? ` • ${u.latencyMs}ms` : ""}`
        : `Tokens unavailable${u.latencyMs ? ` • ${u.latencyMs}ms` : ""}`;

    const usageSpan = document.createElement("span");
    usageSpan.textContent = usageText;
    actions.appendChild(usageSpan);

    const btns = document.createElement("div");
    btns.className = "msg-action-btns";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.innerHTML = `${UI.iconSvg("copy", 13)}<span data-copy-label>Copy</span>`;
    copyBtn.addEventListener("click", () => copyMsgAction(copyBtn));

    const regenBtn = document.createElement("button");
    regenBtn.type = "button";
    regenBtn.className = "msg-action-btn";
    regenBtn.innerHTML = `${UI.iconSvg("refresh", 13)}<span>Regenerate</span>`;
    regenBtn.addEventListener("click", () => regenerateLastResponse());

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "msg-action-btn";
    moreBtn.setAttribute("aria-label", "Message actions");
    moreBtn.innerHTML = UI.iconSvg("more", 13);
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const selection = window.getSelection()?.toString() || "";
      UI.openContextMenu({
        anchorEl: e.currentTarget,
        items: [
          { label: "Copy Full Response", icon: "copy", onSelect: () => copyMsgAction(null) },
          selection
            ? {
                label: "Copy Selected Text",
                icon: "copy",
                onSelect: () => UI.copyText(selection, null, "Selected text copied"),
              }
            : null,
          { label: "Regenerate Response", icon: "refresh", onSelect: () => regenerateLastResponse() },
        ],
      });
    });

    btns.appendChild(copyBtn);
    btns.appendChild(regenBtn);
    btns.appendChild(moreBtn);
    actions.appendChild(btns);
  } else {
    const editInfo = document.createElement("span");
    editInfo.textContent = msg.editedAt ? "Edited" : "";
    actions.appendChild(editInfo);

    const btns = document.createElement("div");
    btns.className = "msg-action-btns";

    const startInlineEdit = () => {
      if (state.isStreaming || !msg.id) return;
      state.inlineEditingMessageId = msg.id;
      const origText = msg.content || "";
      contentDiv.innerHTML = "";

      const editBox = document.createElement("div");
      editBox.className = "inline-edit-box";
      const ta = document.createElement("textarea");
      ta.className = "z-textarea";
      ta.rows = Math.min(8, Math.max(2, origText.split("\n").length));
      ta.value = origText;

      const btnRow = document.createElement("div");
      btnRow.className = "inline-edit-actions";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "z-btn z-btn-sm";
      cancelBtn.textContent = "Cancel";

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "z-btn z-btn-primary z-btn-sm";
      saveBtn.textContent = "Save & Re-run";

      const cancelEdit = async () => {
        if (ta.value.trim() !== origText.trim()) {
          const ok = await UI.confirmDialog({
            title: "Discard Unsaved Message Changes?",
            message: "Your inline edit has unsaved changes. Discard them?",
            confirmLabel: "Discard",
            danger: true,
          });
          if (!ok) return;
        }
        state.inlineEditingMessageId = null;
        renderChatViewport();
      };

      const submitInlineEdit = async () => {
        const nextText = ta.value.trim();
        if (!nextText) return showToast("Message cannot be empty", "error");
        if (nextText.length > 12000) return showToast("Message exceeds 12000 character limit", "error");
        state.inlineEditingMessageId = null;
        await executeEditedMessageRun(msg.id, nextText);
      };

      ta.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          submitInlineEdit();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          cancelEdit();
        }
      });

      cancelBtn.addEventListener("click", cancelEdit);
      saveBtn.addEventListener("click", submitInlineEdit);

      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(saveBtn);
      editBox.appendChild(ta);
      editBox.appendChild(btnRow);
      contentDiv.appendChild(editBox);
      ta.focus();
    };

    if (msg.id) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "msg-action-btn";
      editBtn.innerHTML = `${UI.iconSvg("edit", 13)}<span>Edit</span>`;
      editBtn.addEventListener("click", startInlineEdit);
      btns.appendChild(editBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.innerHTML = `${UI.iconSvg("copy", 13)}<span data-copy-label>Copy</span>`;
    copyBtn.addEventListener("click", () => copyMsgAction(copyBtn));

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "msg-action-btn";
    moreBtn.setAttribute("aria-label", "Message actions");
    moreBtn.innerHTML = UI.iconSvg("more", 13);
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      UI.openContextMenu({
        anchorEl: e.currentTarget,
        items: [
          msg.id ? { label: "Edit Inline", icon: "edit", onSelect: startInlineEdit } : null,
          msg.id ? { label: "Edit in Composer", icon: "edit", onSelect: () => setEditingMessage(msg.id, msg.content) } : null,
          { label: "Copy Message", icon: "copy", onSelect: () => copyMsgAction(null) },
        ],
      });
    });

    btns.appendChild(copyBtn);
    btns.appendChild(moreBtn);
    actions.appendChild(btns);
  }

  bubble.appendChild(actions);
  row.appendChild(bubble);
  dom.chatContainer.appendChild(row);
  return { row, bubble, contentDiv };
}

/* ================= FILE ATTACHMENTS ================= */
function queuePendingFiles(files) {
  for (const file of files) {
    if (file.size > 5 * 1024 * 1024) {
      showToast(`'${file.name}' exceeds 5MB limit`, "error");
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingFiles.push({
        filename: file.name || `pasted-file-${Date.now()}.png`,
        mimeType: file.type || "text/plain",
        sizeBytes: file.size,
        contentBase64: reader.result,
      });
      renderAttachmentStrip();
    };
    reader.readAsDataURL(file);
  }
}

function handleFileSelection(e) {
  queuePendingFiles(Array.from(e.target.files || []));
  dom.fileInput.value = "";
}

function renderAttachmentStrip() {
  dom.attachmentStrip.innerHTML = "";
  state.pendingFiles.forEach((f, idx) => {
    const chip = document.createElement("div");
    chip.className = "att-chip";
    chip.innerHTML = `<span>${UI.iconSvg("paperclip", 13)} ${escapeHtml(f.filename)} (${Math.max(1, Math.round(f.sizeBytes / 1024))} KB)</span>`;

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "z-icon-btn sm";
    rm.setAttribute("aria-label", `Remove ${f.filename}`);
    rm.innerHTML = UI.iconSvg("close", 13);
    rm.addEventListener("click", () => {
      state.pendingFiles.splice(idx, 1);
      renderAttachmentStrip();
    });

    chip.appendChild(rm);
    dom.attachmentStrip.appendChild(chip);
  });
}

/* ================= CHAT STREAMING, EDIT-RERUN & REGENERATE ================= */
async function ensureConversationExists(seedTitle = "New Conversation") {
  if (state.activeConversation) return state.activeConversation;
  const created = await apiJson("/api/conversations", {
    method: "POST",
    body: JSON.stringify({
      title: seedTitle.length > 48 ? `${seedTitle.slice(0, 45)}...` : seedTitle,
      experienceMode: state.experienceMode,
      projectId: state.selectedProjectId || null,
      selectedProviderKey: state.selectedProviderKey,
      selectedModelId: state.selectedModelId,
      modelSelectionMode: state.modelSelectionMode,
      selectedAgentId: state.selectedAgentId,
    }),
  });
  state.activeConversation = created.conversation;
  await loadConversations(false);
  return state.activeConversation;
}

function setStreamingUiState(active, label = "Streaming...") {
  state.isStreaming = active;
  dom.sendBtn.disabled = active;
  dom.sendBtn.classList.toggle("is-loading", active);
  dom.sendBtn.textContent = active ? label : "Send";
  if (dom.stopBtn) {
    dom.stopBtn.hidden = !active;
  }
}

async function executeEditedMessageRun(editMsgId, nextText) {
  if (state.isStreaming || !state.activeConversation) return;
  setStreamingUiState(true, "Re-running...");
  try {
    await apiJson(`/api/conversations/${state.activeConversation.id}/messages/${editMsgId}`, {
      method: "PATCH",
      body: JSON.stringify({ content: nextText }),
    });
    await selectConversation(state.activeConversation.id);
    await streamResponseFromBackend({
      conversationId: state.activeConversation.id,
      message: nextText,
      regenerate: true,
    });
  } catch (err) {
    if (err.name === "AbortError") showToast("Generation stopped.");
    else showToast(err.message || "Failed to update & re-run message", "error");
  } finally {
    state.streamAbortController = null;
    setStreamingUiState(false);
  }
}

async function sendChatMessage() {
  if (state.isStreaming) return;
  const text = dom.userInput.value.trim();
  if (!text) return showToast("Please enter a message", "error");
  if (text.length > 12000) return showToast("Message exceeds 12000 character limit", "error");

  setStreamingUiState(true, "Streaming...");

  try {
    const conv = await ensureConversationExists(text);

    let isRegenerateFromEdit = false;
    if (state.editingMessageId) {
      const editMsgId = state.editingMessageId;
      await apiJson(`/api/conversations/${conv.id}/messages/${editMsgId}`, {
        method: "PATCH",
        body: JSON.stringify({ content: text }),
      });
      clearEditingState();
      isRegenerateFromEdit = true;
      await selectConversation(conv.id);
    }

    const attachmentIds = [];
    for (const file of state.pendingFiles) {
      const up = await apiJson(`/api/conversations/${conv.id}/attachments`, {
        method: "POST",
        body: JSON.stringify(file),
      });
      if (up.attachment?.id) attachmentIds.push(up.attachment.id);
    }

    const uploadedPreview = [...state.pendingFiles];
    state.pendingFiles = [];
    renderAttachmentStrip();

    dom.userInput.value = "";
    dom.userInput.style.height = "40px";
    if (dom.charCount) dom.charCount.textContent = "0/12000";

    if (!isRegenerateFromEdit) {
      const emptyHero = dom.chatContainer.querySelector(".empty-hero");
      if (emptyHero) emptyHero.remove();

      const localUserMsg = {
        role: "user",
        content: text,
        attachments: uploadedPreview.map((p) => ({ filename: p.filename })),
      };
      state.messages.push(localUserMsg);
      appendMessageElement(localUserMsg, { isLatest: true });
    }

    await streamResponseFromBackend({
      conversationId: conv.id,
      message: text,
      attachmentIds,
      regenerate: isRegenerateFromEdit,
    });
  } catch (err) {
    if (err.name === "AbortError") showToast("Generation stopped.");
    else showToast(err.message || "Failed to send message", "error");
  } finally {
    state.streamAbortController = null;
    setStreamingUiState(false);
  }
}

async function regenerateLastResponse() {
  if (state.isStreaming || !state.activeConversation) return;
  setStreamingUiState(true, "Regenerating...");
  try {
    while (state.messages.length && state.messages[state.messages.length - 1].role === "assistant") {
      state.messages.pop();
    }
    renderChatViewport();
    await streamResponseFromBackend({
      conversationId: state.activeConversation.id,
      regenerate: true,
    });
  } catch (err) {
    if (err.name === "AbortError") showToast("Generation stopped.");
    else showToast(err.message || "Regeneration failed", "error");
  } finally {
    state.streamAbortController = null;
    setStreamingUiState(false);
  }
}

async function streamResponseFromBackend(payload) {
  const controller = new AbortController();
  state.streamAbortController = controller;

  const liveRow = document.createElement("div");
  liveRow.className = "message-row assistant is-latest";
  liveRow.innerHTML = `
    <div class="message-bubble">
      <div class="msg-meta-header" id="liveMetaHeader">
        <span class="z-badge"><span class="z-spinner"></span> Thinking...</span>
      </div>
      <div id="liveFallbackBox"></div>
      <div class="execution-box" id="liveExecBox" hidden>
        <div class="builder-panel-title">Execution Plan &amp; Tool Activity</div>
        <div class="execution-list" id="liveExecList"></div>
      </div>
      <div class="msg-content" id="liveStreamContent"><em>Generating response...</em></div>
    </div>
  `;
  dom.chatContainer.appendChild(liveRow);
  dom.chatContainer.scrollTop = dom.chatContainer.scrollHeight;

  const liveMetaHeader = liveRow.querySelector("#liveMetaHeader");
  const liveFallbackBox = liveRow.querySelector("#liveFallbackBox");
  const liveExecBox = liveRow.querySelector("#liveExecBox");
  const liveExecList = liveRow.querySelector("#liveExecList");
  const liveContent = liveRow.querySelector("#liveStreamContent");

  let accumulated = "";
  let receivedTerminalEvent = false;

  const appendRetryButton = () => {
    const retryWrap = document.createElement("div");
    retryWrap.className = "msg-actions";
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "z-btn z-btn-sm z-btn-primary";
    retryBtn.innerHTML = `${UI.iconSvg("refresh", 13)}<span>Retry Response</span>`;
    retryBtn.addEventListener("click", () => {
      liveRow.remove();
      regenerateLastResponse();
    });
    retryWrap.appendChild(retryBtn);
    liveRow.querySelector(".message-bubble")?.appendChild(retryWrap);
  };

  try {
    const res = await apiFetch("/api/chat/stream", {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({
        ...payload,
        agentId: state.selectedAgentId,
        providerKey: state.selectedProviderKey,
        modelId: state.selectedModelId,
        selectionMode: state.modelSelectionMode,
        experienceMode: state.experienceMode,
        projectId: state.selectedProjectId || null,
      }),
    });

    if (!res.ok) {
      liveRow.remove();
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.message || `Stream failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";

      for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        let eventName = "message";
        let dataStr = "";
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;
        let data;
        try {
          data = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (eventName === "meta") {
          liveMetaHeader.innerHTML = `<span class="z-badge">${escapeHtml(data.agentName)}</span>`;
        } else if (eventName === "plan") {
          liveExecBox.hidden = false;
          liveExecList.innerHTML = (data.steps || []).map((s, idx) => `<div>${idx + 1}. ${escapeHtml(s)}</div>`).join("");
        } else if (eventName === "tool") {
          liveExecBox.hidden = false;
          const line = document.createElement("div");
          line.innerHTML = `• Tool <strong>${escapeHtml(data.tool)}</strong> [${escapeHtml(data.status)}]: ${escapeHtml(data.detail)}`;
          liveExecList.appendChild(line);
        } else if (eventName === "fallback") {
          liveFallbackBox.innerHTML = `<div class="fallback-banner">Fallback triggered: '${escapeHtml(
            data.fromModelId
          )}' failed (${escapeHtml(data.reason)}). Switching to '${escapeHtml(data.toModelId)}'.</div>`;
        } else if (eventName === "delta") {
          accumulated += data.text || "";
          liveContent.innerHTML = formatMarkdown(accumulated);
          dom.chatContainer.scrollTop = dom.chatContainer.scrollHeight;
        } else if (eventName === "error") {
          receivedTerminalEvent = true;
          liveMetaHeader.innerHTML = `<span class="z-badge error">Inference Failed</span>`;
          liveContent.innerHTML = `<div class="z-empty"><div class="z-empty-title">${escapeHtml(
            data.message || "Model inference error"
          )}</div></div>`;
          appendRetryButton();
          throw new Error(data.message || "Model inference error");
        } else if (eventName === "done") {
          receivedTerminalEvent = true;
          liveRow.remove();
          await selectConversation(data.conversationId);
          await loadConversations(false);
          return;
        }
      }
    }

    if (!receivedTerminalEvent) {
      liveMetaHeader.innerHTML = `<span class="z-badge warning">Stream Interrupted</span>`;
      if (!accumulated) {
        liveContent.innerHTML = `<em>Connection interrupted before a response was received.</em>`;
      } else {
        liveContent.innerHTML =
          formatMarkdown(accumulated) +
          `<p><em class="pill-sub">[Stream connection interrupted before completion]</em></p>`;
      }
      appendRetryButton();
      showToast("Streaming connection ended unexpectedly before completion.", "error");
    }
  } catch (err) {
    if (err.name === "AbortError") {
      liveMetaHeader.innerHTML = `<span class="z-badge warning">Stopped</span>`;
      if (!accumulated) {
        liveRow.remove();
      } else {
        liveContent.innerHTML =
          formatMarkdown(accumulated) + `<p><em class="pill-sub">[Generation stopped by user]</em></p>`;
        appendRetryButton();
      }
    }
    throw err;
  }
}

/* ================= MODEL SELECTOR MODAL ================= */
function isModelDefault(m) {
  if (state.modelDefaults?.autoModelSelection) return false;
  if (state.modelDefaults?.userDefaultModelId) {
    return (
      state.modelDefaults.userDefaultModelId === m.modelIdentifier &&
      (!state.modelDefaults.userDefaultProviderKey || state.modelDefaults.userDefaultProviderKey === m.providerKey)
    );
  }
  return Boolean(m.isDefault);
}

function renderModelModal() {
  const tabsEl = document.getElementById("modelCategoryTabs");
  const gridEl = document.getElementById("modelCardsGrid");
  const autoCard = document.getElementById("autoModelCard");
  const setAutoDefaultBtn = document.getElementById("setAutoDefaultBtn");

  if (autoCard) autoCard.classList.toggle("selected", state.modelSelectionMode === "auto");
  if (setAutoDefaultBtn) {
    setAutoDefaultBtn.textContent = state.modelDefaults?.autoModelSelection ? "Default active" : "Set Default";
  }

  const cats = [{ key: "all", label: "All Models" }, ...state.availableCategories];
  if (!cats.some((c) => c.key === state.activeModelCategory)) state.activeModelCategory = "all";

  tabsEl.innerHTML = cats
    .map(
      (c) =>
        `<button type="button" class="cat-tab ${state.activeModelCategory === c.key ? "active" : ""}" data-cat="${escapeHtml(
          c.key
        )}">${escapeHtml(c.label)}</button>`
    )
    .join("");

  tabsEl.querySelectorAll(".cat-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeModelCategory = btn.dataset.cat;
      renderModelModal();
    });
  });

  const allowAdmin = canManageProviders();
  const q = state.modelSearchQuery.trim().toLowerCase();
  const filtered = state.models.filter((m) => {
    const isWorking = m.availabilityStatus === "available" || m.availabilityStatus === "unverified";
    if (!isWorking) return false;
    const catMatch =
      state.activeModelCategory === "all" ||
      (m.categories || []).includes(state.activeModelCategory);
    if (!catMatch) return false;
    if (!q) return true;
    const searchable = allowAdmin
      ? `${m.displayName} ${m.providerName} ${m.modelIdentifier} ${m.description}`
      : `${m.displayName} ${m.modelIdentifier} ${m.description}`;
    return searchable.toLowerCase().includes(q);
  });

  gridEl.innerHTML = "";
  if (!filtered.length) {
    gridEl.innerHTML = `<div class="z-empty"><div class="z-empty-title">No models matched "${escapeHtml(
      state.modelSearchQuery
    )}"</div><div>Try another search term or switch categories.</div></div>`;
    return;
  }

  for (const m of filtered) {
    const isSelected =
      state.modelSelectionMode !== "auto" &&
      state.selectedModelId === m.modelIdentifier &&
      (!state.selectedProviderKey || state.selectedProviderKey === m.providerKey);

    const caps = [];
    if (m.capabilities?.streaming) caps.push("Streaming");
    if (m.capabilities?.tools) caps.push("Tools");
    if (m.capabilities?.vision) caps.push("Vision");
    if (m.capabilities?.reasoning) caps.push("Reasoning");

    const isSelectable = m.availabilityStatus === "available" || m.availabilityStatus === "unverified";
    const badgeClass =
      m.availabilityStatus === "available"
        ? "available"
        : m.availabilityStatus === "unverified"
        ? "warning"
        : "unavailable";
    const ctxLabel = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k ctx` : "Standard ctx";
    const subLabel = allowAdmin ? `${UI.highlightHtml(m.providerName, q)} • ${ctxLabel}` : ctxLabel;
    const statusText = allowAdmin
      ? m.availabilityStatus
      : isSelectable
      ? "Available"
      : "Unavailable";

    const card = document.createElement("div");
    card.className = `select-card ${isSelected ? "selected" : ""} ${!isSelectable ? "unavailable" : ""}`;
    card.innerHTML = `
      <div class="builder-actions-row">
        <div>
          <div class="pill-title">${UI.highlightHtml(m.displayName, q)}</div>
          <div class="pill-sub">${subLabel}</div>
        </div>
        <div class="modal-inline-actions">
          <span class="z-badge ${badgeClass}" title="${escapeHtml(m.availabilityNote || "")}">${escapeHtml(
      statusText
    )}</span>
          <button type="button" class="z-icon-btn sm model-card-menu" aria-label="Model actions">${UI.iconSvg(
            "more",
            14
          )}</button>
        </div>
      </div>
      <div class="pill-sub">${UI.highlightHtml(m.description, q)}</div>
      <div class="modal-inline-actions">
        ${caps.map((c) => `<span class="z-badge neutral">${c}</span>`).join("")}
      </div>
      <div class="modal-inline-actions">
        <button type="button" class="z-btn z-btn-sm z-btn-primary" style="flex:1;" ${!isSelectable ? "disabled" : ""} data-act="select">${
      isSelected ? "Selected" : "Select"
    }</button>
        <button type="button" class="z-btn z-btn-sm" ${!isSelectable ? "disabled" : ""} data-act="default">${
      isModelDefault(m) ? "Default" : "Set Default"
    }</button>
      </div>
    `;

    const selectThisModel = () => {
      state.modelSelectionMode = "specific";
      state.selectedProviderKey = m.providerKey;
      state.selectedModelId = m.modelIdentifier;
      syncActiveSelectionsToConversation();
      updateTopBarPills();
      closeModal("modelModal");
      showToast(`Active model: ${m.displayName}`, "success");
    };

    const setDefaultThisModel = async () => {
      await setDefaultModelPreference({ providerKey: m.providerKey, modelId: m.modelIdentifier });
      try {
        const fresh = await apiJson("/api/models");
        state.models = fresh.models || [];
        state.modelDefaults = fresh.defaults || state.modelDefaults;
      } catch (err) {
        showToast(err.message, "error");
      }
      renderModelModal();
    };

    card.querySelector('[data-act="select"]').addEventListener("click", selectThisModel);
    card.querySelector('[data-act="default"]').addEventListener("click", setDefaultThisModel);
    card.querySelector(".model-card-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      UI.openContextMenu({
        anchorEl: e.currentTarget,
        items: [
          { label: "Use Model", icon: "play", disabled: !isSelectable, onSelect: selectThisModel },
          { label: "Set as Default", icon: "pin", disabled: !isSelectable, onSelect: setDefaultThisModel },
          {
            label: "Copy Model ID",
            icon: "copy",
            onSelect: () => UI.copyText(`${m.providerKey}/${m.modelIdentifier}`, null, "Model ID copied"),
          },
        ],
      });
    });

    gridEl.appendChild(card);
  }
}

async function setDefaultModelPreference(payload) {
  try {
    const res = await apiJson("/api/models/default", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.modelDefaults = {
      ...state.modelDefaults,
      autoModelSelection: Boolean(res.autoModelSelection ?? payload.autoMode),
      userDefaultProviderKey: res.defaultProviderKey ?? state.modelDefaults.userDefaultProviderKey,
      userDefaultModelId: res.defaultModelId ?? state.modelDefaults.userDefaultModelId,
    };
    if (document.getElementById("modelModal")?.classList.contains("open")) renderModelModal();
    showToast(res.message || "Default model updated", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

/* ================= AGENT SELECTOR & BUILDER ================= */
function renderAgentModal() {
  const modelSelect = document.getElementById("builderModelSelect");
  const availModels = state.models.filter((m) => m.availabilityStatus === "available");
  modelSelect.innerHTML =
    `<option value="default">Inherit Workspace Default</option><option value="auto">Automatic Selection</option>` +
    availModels
      .map(
        (m) =>
          `<option value="${escapeHtml(m.providerKey)}::${escapeHtml(m.modelIdentifier)}">${escapeHtml(
            m.displayName
          )} (${escapeHtml(m.providerName)})</option>`
      )
      .join("");

  const grid = document.getElementById("agentCardsGrid");
  const q = state.agentSearchQuery.trim().toLowerCase();
  const filtered = state.agents.filter((a) => {
    if (!q) return true;
    return `${a.name} ${a.category} ${a.description} ${a.experienceScope}`.toLowerCase().includes(q);
  });

  grid.innerHTML = "";
  if (!filtered.length) {
    grid.innerHTML = `<div class="z-empty"><div class="z-empty-title">No agents matched "${escapeHtml(
      state.agentSearchQuery
    )}"</div></div>`;
    return;
  }

  for (const agent of filtered) {
    const isSelected = state.selectedAgentId === agent.id;
    const perms = Object.entries(agent.toolPermissions || {})
      .filter(([, v]) => v)
      .map(([k]) => k);

    const card = document.createElement("div");
    card.className = `select-card ${isSelected ? "selected" : ""}`;
    card.innerHTML = `
      <div class="builder-actions-row">
        <div>
          <div class="pill-title">${UI.highlightHtml(agent.name, q)}</div>
          <div class="pill-sub">${UI.highlightHtml(agent.category, q)} • ${escapeHtml(agent.experienceScope)}</div>
        </div>
        <div class="modal-inline-actions">
          <span class="z-badge">${agent.isBuiltIn ? "Core" : "Custom"}</span>
          <button type="button" class="z-icon-btn sm agent-card-menu" aria-label="Agent actions">${UI.iconSvg(
            "more",
            14
          )}</button>
        </div>
      </div>
      <div class="pill-sub">${UI.highlightHtml(agent.description || "", q)}</div>
      <div class="modal-inline-actions">
        ${perms.map((p) => `<span class="z-badge neutral">${escapeHtml(p)}</span>`).join("")}
      </div>
      <div class="modal-inline-actions">
        <button type="button" class="z-btn z-btn-sm z-btn-primary" style="flex:1;" data-act="select">${
      isSelected ? "Active" : "Use Agent"
    }</button>
        ${
          !agent.isBuiltIn
            ? `<button type="button" class="z-btn z-btn-sm" data-act="edit">Edit</button>`
            : `<button type="button" class="z-btn z-btn-sm" data-act="duplicate">Duplicate</button>`
        }
      </div>
    `;

    const useAgent = () => {
      state.selectedAgentId = agent.id;
      syncActiveSelectionsToConversation();
      updateTopBarPills();
      closeModal("agentModal");
      showToast(`Active agent: ${agent.name}`, "success");
    };

    const duplicateAgent = async () => {
      try {
        const res = await apiJson("/api/agents", {
          method: "POST",
          body: JSON.stringify({
            name: `Copy of ${agent.name}`.slice(0, 80),
            description: agent.description || "",
            category: agent.category || "general",
            experienceScope: agent.experienceScope || state.experienceMode,
            systemInstructions: agent.systemInstructions,
            providerKey: agent.providerKey || null,
            modelId: agent.modelId || null,
            modelSelectionMode: agent.modelSelectionMode || "default",
            toolPermissions: agent.toolPermissions || {},
          }),
        });
        const fresh = await apiJson("/api/agents");
        state.agents = fresh.agents || [];
        renderAgentModal();
        showToast(`Duplicated as '${res.agent.name}'`, "success");
      } catch (err) {
        showToast(err.message || "Failed to duplicate agent", "error");
      }
    };

    const deleteAgent = async () => {
      const ok = await UI.confirmDialog({
        title: `Delete Custom Agent '${agent.name}'?`,
        message: "This custom agent configuration will be permanently removed.",
        confirmLabel: "Delete Agent",
        danger: true,
      });
      if (!ok) return;
      try {
        await apiJson(`/api/agents/${agent.id}`, { method: "DELETE" });
        const fresh = await apiJson("/api/agents");
        state.agents = fresh.agents || [];
        if (state.selectedAgentId === agent.id) {
          state.selectedAgentId = state.agents[0]?.id || null;
          updateTopBarPills();
        }
        renderAgentModal();
        showToast(`Deleted agent '${agent.name}'`, "success");
      } catch (err) {
        showToast(err.message || "Failed to delete agent", "error");
      }
    };

    card.querySelector('[data-act="select"]').addEventListener("click", useAgent);
    card.querySelector('[data-act="edit"]')?.addEventListener("click", () => openAgentBuilderForEdit(agent));
    card.querySelector('[data-act="duplicate"]')?.addEventListener("click", duplicateAgent);
    card.querySelector(".agent-card-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      UI.openContextMenu({
        anchorEl: e.currentTarget,
        items: [
          { label: "Use Agent", icon: "play", onSelect: useAgent },
          { label: "Duplicate to Custom Agent", icon: "duplicate", onSelect: duplicateAgent },
          {
            label: "Copy System Instructions",
            icon: "copy",
            onSelect: () => UI.copyText(agent.systemInstructions || "", null, "Instructions copied"),
          },
          !agent.isBuiltIn ? { separator: true } : null,
          !agent.isBuiltIn ? { label: "Edit", icon: "edit", onSelect: () => openAgentBuilderForEdit(agent) } : null,
          !agent.isBuiltIn
            ? { label: "Delete Agent", icon: "trash", danger: true, onSelect: deleteAgent }
            : null,
        ],
      });
    });

    grid.appendChild(card);
  }
}

function openAgentBuilderForCreate() {
  state.editingAgentId = null;
  document.getElementById("agentBuilderTitle").textContent = "Custom Agent Builder";
  document.getElementById("saveCustomAgentBtn").textContent = "Save Custom Agent";
  document.getElementById("builderName").value = "";
  document.getElementById("builderCategory").value = "general";
  document.getElementById("builderScope").value = state.experienceMode;
  document.getElementById("builderModelSelect").value = "default";
  document.getElementById("builderDescription").value = "";
  document.getElementById("builderInstructions").value = "";
  document.getElementById("builderPermWeb").checked = false;
  document.getElementById("builderPermFiles").checked = true;
  document.getElementById("builderPermProject").checked = true;
  document.getElementById("builderPermMetrics").checked = false;
  document.getElementById("agentBuilderForm").hidden = false;
}

function openAgentBuilderForEdit(agent) {
  state.editingAgentId = agent.id;
  document.getElementById("agentBuilderTitle").textContent = `Edit Custom Agent: ${agent.name}`;
  document.getElementById("saveCustomAgentBtn").textContent = "Update Custom Agent";
  document.getElementById("builderName").value = agent.name || "";
  document.getElementById("builderCategory").value = agent.category || "general";
  document.getElementById("builderScope").value = agent.experienceScope || "personal";
  if (agent.modelSelectionMode === "auto") {
    document.getElementById("builderModelSelect").value = "auto";
  } else if (agent.modelSelectionMode === "specific" && agent.providerKey && agent.modelId) {
    document.getElementById("builderModelSelect").value = `${agent.providerKey}::${agent.modelId}`;
  } else {
    document.getElementById("builderModelSelect").value = "default";
  }
  document.getElementById("builderDescription").value = agent.description || "";
  document.getElementById("builderInstructions").value = agent.systemInstructions || "";
  document.getElementById("builderPermWeb").checked = Boolean(agent.toolPermissions?.webSearch);
  document.getElementById("builderPermFiles").checked = agent.toolPermissions?.attachmentReader !== false;
  document.getElementById("builderPermProject").checked = agent.toolPermissions?.projectContext !== false;
  document.getElementById("builderPermMetrics").checked = Boolean(agent.toolPermissions?.workspaceMetrics);
  document.getElementById("agentBuilderForm").hidden = false;
}

async function saveCustomAgentForm() {
  const name = document.getElementById("builderName").value.trim();
  const category = document.getElementById("builderCategory").value;
  const experienceScope = document.getElementById("builderScope").value;
  const modelVal = document.getElementById("builderModelSelect").value;
  const description = document.getElementById("builderDescription").value.trim();
  const systemInstructions = document.getElementById("builderInstructions").value.trim();

  if (!name || !systemInstructions) {
    return showToast("Agent name and system instructions are required", "error");
  }

  let modelSelectionMode = "default";
  let providerKey = null;
  let modelId = null;
  if (modelVal === "auto") modelSelectionMode = "auto";
  else if (modelVal.includes("::")) {
    modelSelectionMode = "specific";
    [providerKey, modelId] = modelVal.split("::");
  }

  const payload = {
    name,
    category,
    experienceScope,
    description,
    systemInstructions,
    providerKey,
    modelId,
    modelSelectionMode,
    toolPermissions: {
      webSearch: document.getElementById("builderPermWeb").checked,
      attachmentReader: document.getElementById("builderPermFiles").checked,
      projectContext: document.getElementById("builderPermProject").checked,
      workspaceMetrics: document.getElementById("builderPermMetrics").checked,
    },
  };

  try {
    if (state.editingAgentId) {
      const res = await apiJson(`/api/agents/${state.editingAgentId}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      const idx = state.agents.findIndex((a) => a.id === state.editingAgentId);
      if (idx !== -1) state.agents[idx] = res.agent;
      showToast(`Updated custom agent '${res.agent.name}'`, "success");
    } else {
      const res = await apiJson("/api/agents", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.agents.push(res.agent);
      state.selectedAgentId = res.agent.id;
      showToast(`Created custom agent '${res.agent.name}'`, "success");
    }
    state.editingAgentId = null;
    updateTopBarPills();
    document.getElementById("agentBuilderForm").hidden = true;
    renderAgentModal();
  } catch (err) {
    showToast(err.message || "Failed to save custom agent", "error");
  }
}

/* ================= DEVELOPER & ORG CONSOLE ================= */
function switchConsoleTab(tab) {
  const allowAdmin = canManageProviders();
  const effectiveTab = tab === "providers" && !allowAdmin ? "models" : tab;
  document.querySelectorAll("#consoleTabs .cat-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === effectiveTab);
  });
  const provTab = document.getElementById("consoleTabProviders");
  const modTab = document.getElementById("consoleTabModels");
  const usageTab = document.getElementById("consoleTabUsage");
  const orgTab = document.getElementById("consoleTabOrganization");
  if (provTab) provTab.hidden = effectiveTab !== "providers";
  if (modTab) modTab.hidden = effectiveTab !== "models";
  if (usageTab) usageTab.hidden = effectiveTab !== "usage";
  if (orgTab) orgTab.hidden = effectiveTab !== "organization";
}

async function loadConsoleData() {
  try {
    const [modelRes, usageRes, orgRes, auditRes] = await Promise.all([
      apiJson("/api/models"),
      apiJson("/api/usage/summary?days=30"),
      apiJson("/api/org"),
      apiJson("/api/org/audit-logs").catch(() => ({ logs: [] })),
    ]);

    state.orgData = orgRes;
    const allowAdmin = canManageProviders();
    let provRes = { providers: [] };
    if (allowAdmin) {
      provRes = await apiJson("/api/providers");
    }

    state.providers = provRes.providers || [];
    state.models = modelRes.models || [];
    state.availableCategories = modelRes.availableCategories || [];
    state.auditLogs = auditRes.logs || [];

    applyWorkspaceAdminVisibility();
    if (allowAdmin) {
      renderConsoleProviders();
    }
    renderConsoleModels();
    renderConsoleUsage(usageRes);
    renderConsoleOrganization(orgRes, state.auditLogs);
    updateTopBarPills();
  } catch (err) {
    showToast(err.message || "Failed to load console data", "error");
  }
}

function renderConsoleProviders() {
  if (!canManageProviders()) return;
  const container = document.getElementById("consoleTabProviders");
  if (!container) return;
  container.innerHTML = state.providers
    .map(
      (p) => `
    <div class="select-card" style="margin-bottom:10px;" data-provider="${escapeHtml(p.providerKey)}">
      <div class="builder-actions-row">
        <div>
          <strong>${escapeHtml(p.displayName)}</strong>
          <span class="z-badge ${
            p.status === "connected" || p.status === "configured" ? "available" : p.status === "disabled" ? "disabled" : "unavailable"
          }">${escapeHtml(p.status)}</span>
          <div class="pill-sub">${escapeHtml(p.description)}</div>
          <div class="pill-sub">Credential source: <strong>${escapeHtml(p.credentialSource)}</strong> ${
        p.maskedKey ? `(${escapeHtml(p.maskedKey)})` : ""
      }</div>
          ${p.lastError ? `<div class="z-badge error">${escapeHtml(p.lastError)}</div>` : ""}
        </div>
        <label class="z-switch" title="Enabled">
          <input type="checkbox" class="prov-enabled" role="switch" ${p.enabled ? "checked" : ""}>
          <span class="z-switch-track"></span>
        </label>
      </div>
      <div class="form-grid">
        <div>
          <label class="field-label">Base URL</label>
          <input class="z-input prov-baseurl" value="${escapeHtml(p.baseUrl || "")}" placeholder="https://...">
        </div>
        <div>
          <label class="field-label">API Key (Encrypted on Server, Write-Only)</label>
          <div class="z-password-field">
            <input type="password" id="conProvKey_${escapeHtml(p.providerKey)}" class="z-input prov-apikey" placeholder="${
        p.hasCredentials ? "Configured (enter new key to override)" : "Enter API key..."
      }" autocomplete="off">
            <button type="button" class="z-icon-btn sm z-password-toggle" data-toggle-password="conProvKey_${escapeHtml(
              p.providerKey
            )}"></button>
          </div>
        </div>
      </div>
      <div class="modal-inline-actions" style="justify-content:flex-end;">
        ${p.credentialSource === "database" ? `<button type="button" class="z-btn z-btn-sm z-btn-danger prov-clear-btn">Clear DB Key</button>` : ""}
        <button type="button" class="z-btn z-btn-sm prov-test-btn">Test Connection</button>
        <button type="button" class="z-btn z-btn-sm z-btn-primary prov-save-btn">Save &amp; Verify</button>
      </div>
    </div>`
    )
    .join("");

  UI.wirePasswordToggles(container);

  container.querySelectorAll("[data-provider]").forEach((card) => {
    const key = card.dataset.provider;
    card.querySelector(".prov-save-btn").addEventListener("click", async () => {
      const enabled = card.querySelector(".prov-enabled").checked;
      const baseUrl = card.querySelector(".prov-baseurl").value.trim();
      const apiKey = card.querySelector(".prov-apikey").value.trim();
      try {
        await apiJson(`/api/providers/${key}`, {
          method: "PUT",
          body: JSON.stringify({ enabled, baseUrl, ...(apiKey ? { apiKey } : {}) }),
        });
        showToast(`Saved & verified '${key}'`, "success");
        await loadConsoleData();
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    card.querySelector(".prov-test-btn").addEventListener("click", async () => {
      try {
        const res = await apiJson(`/api/providers/${key}/test`, { method: "POST" });
        showToast(`'${key}' status: ${res.provider.status}`, "success");
        await loadConsoleData();
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    const clearBtn = card.querySelector(".prov-clear-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", async () => {
        const ok = await UI.confirmDialog({
          title: `Clear Stored DB Key for '${key}'?`,
          message: "This removes the database-encrypted credential for this provider.",
          confirmLabel: "Clear Key",
          danger: true,
        });
        if (!ok) return;
        try {
          await apiJson(`/api/providers/${key}`, {
            method: "PUT",
            body: JSON.stringify({ clearKey: true }),
          });
          showToast(`Cleared persisted key for '${key}'`, "success");
          await loadConsoleData();
        } catch (err) {
          showToast(err.message || "Failed to clear persisted key", "error");
        }
      });
    }
  });
}

function renderConsoleModels() {
  const allowAdmin = canManageProviders();
  const container = document.getElementById("consoleTabModels");
  container.innerHTML = `
    ${
      allowAdmin
        ? `
    <div class="select-card" style="margin-bottom:14px;">
      <h4 class="builder-panel-title">Register Custom Model</h4>
      <div class="form-grid">
        <div>
          <label class="field-label">Provider</label>
          <select class="z-select" id="regModelProvider">
            ${state.providers.map((p) => `<option value="${escapeHtml(p.providerKey)}">${escapeHtml(p.displayName)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="field-label">Model Identifier</label>
          <input class="z-input" id="regModelId" placeholder="e.g., qwen2.5-coder:14b or openai/gpt-4.1">
        </div>
        <div>
          <label class="field-label">Display Name</label>
          <input class="z-input" id="regModelName" placeholder="e.g., Qwen 2.5 Coder 14B">
        </div>
        <div>
          <label class="field-label">Context Window</label>
          <input type="number" class="z-input" id="regModelCtx" value="32768">
        </div>
      </div>
      <div class="builder-perms-row">
        <label class="z-check-label"><input type="checkbox" id="regCapStream" checked> Streaming</label>
        <label class="z-check-label"><input type="checkbox" id="regCapTools"> Tools</label>
        <label class="z-check-label"><input type="checkbox" id="regCapVision"> Vision</label>
        <label class="z-check-label"><input type="checkbox" id="regCapReason"> Reasoning</label>
      </div>
      <button type="button" class="z-btn z-btn-sm z-btn-primary" id="registerModelBtn" style="align-self:flex-end;">Register Model</button>
    </div>`
        : ""
    }
    <div class="z-search-field" style="margin-bottom:10px;">
      <span class="z-search-icon">${UI.iconSvg("search", 14)}</span>
      <input type="search" class="z-input" id="consoleModelSearchInput" placeholder="Filter registered models...">
      <button type="button" class="z-search-clear" aria-label="Clear filter">${UI.iconSvg("close", 13)}</button>
    </div>
    <div id="consoleModelsList"></div>
  `;

  UI.wireSearchFields(container);

  const renderModelRows = (query = "") => {
    const q = query.trim().toLowerCase();
    const rows = state.models.filter((m) =>
      !q
        ? true
        : (allowAdmin
            ? `${m.displayName} ${m.providerKey} ${m.modelIdentifier}`
            : `${m.displayName} ${m.modelIdentifier}`
          )
            .toLowerCase()
            .includes(q)
    );
    const box = document.getElementById("consoleModelsList");
    if (!rows.length) {
      box.innerHTML = `<div class="z-empty"><div class="z-empty-title">No models match filter</div></div>`;
      return;
    }
    box.innerHTML = rows
      .map(
        (m) => `
      <div class="builder-actions-row" style="padding:8px 10px; border-bottom:1px solid var(--border-subtle); font-size:12.5px;">
        <div>
          <strong>${UI.highlightHtml(m.displayName, q)}</strong>
          ${
            allowAdmin
              ? `<span class="pill-sub">(${UI.highlightHtml(m.providerKey, q)} / ${UI.highlightHtml(m.modelIdentifier, q)})</span>`
              : ""
          }
        </div>
        <div class="modal-inline-actions">
          ${
            allowAdmin
              ? `<button type="button" class="z-btn z-btn-sm" data-copy-model="${escapeHtml(m.providerKey)}/${escapeHtml(
                  m.modelIdentifier
                )}">Copy ID</button>`
              : ""
          }
          <span class="z-badge ${m.availabilityStatus}">${escapeHtml(
          allowAdmin
            ? m.availabilityStatus
            : m.availabilityStatus === "available" || m.availabilityStatus === "unverified"
            ? "Available"
            : "Unavailable"
        )}</span>
        </div>
      </div>`
      )
      .join("");
    box.querySelectorAll("[data-copy-model]").forEach((btn) => {
      btn.addEventListener("click", () => UI.copyText(btn.dataset.copyModel, btn, "Model ID copied"));
    });
  };

  renderModelRows("");
  document.getElementById("consoleModelSearchInput").addEventListener("input", (e) => renderModelRows(e.target.value));

  document.getElementById("registerModelBtn")?.addEventListener("click", async () => {
    try {
      await apiJson("/api/models", {
        method: "POST",
        body: JSON.stringify({
          providerKey: document.getElementById("regModelProvider").value,
          modelIdentifier: document.getElementById("regModelId").value.trim(),
          displayName: document.getElementById("regModelName").value.trim(),
          contextWindow: Number(document.getElementById("regModelCtx").value) || null,
          capabilities: {
            streaming: document.getElementById("regCapStream").checked,
            tools: document.getElementById("regCapTools").checked,
            vision: document.getElementById("regCapVision").checked,
            reasoning: document.getElementById("regCapReason").checked,
          },
        }),
      });
      showToast("Custom model registered", "success");
      await loadConsoleData();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

function renderConsoleUsage(usage) {
  const t = usage.totals || {};
  const m = t.measuredUsage || {};
  const c = t.estimatedCost || {};
  const container = document.getElementById("consoleTabUsage");

  container.innerHTML = `
    <div class="stats-grid" style="margin-bottom:14px;">
      <div class="stat-box">
        <div class="stat-label">Total Requests (30d)</div>
        <div class="stat-value">${t.requests ?? 0}</div>
        <div class="stat-note">${t.successfulRequests ?? 0} ok • ${t.fallbackRequests ?? 0} fallback • ${t.errorRequests ?? 0} errors</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Measured Tokens</div>
        <div class="stat-value">${(m.totalTokens ?? 0).toLocaleString()}</div>
        <div class="stat-note">${(m.inputTokens ?? 0).toLocaleString()} in / ${(m.outputTokens ?? 0).toLocaleString()} out</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Estimated Cost (USD)</div>
        <div class="stat-value">$${Number(c.totalUsd || 0).toFixed(5)}</div>
        <div class="stat-note">Estimate only (${c.requestsWithEstimatedCost ?? 0} rated requests)</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Avg Latency</div>
        <div class="stat-value">${t.avgLatencyMs ?? 0}ms</div>
        <div class="stat-note">Measured end-to-end</div>
      </div>
    </div>
    <div class="pill-sub" style="margin-bottom:10px;">
      <strong>Measurement policy:</strong> ${escapeHtml(m.note || "")} ${escapeHtml(c.note || "")}
    </div>
    <h4 style="margin-bottom:8px; font-size:13px;">By Model</h4>
    ${(usage.byModel || []).length === 0 ? `<div class="z-empty">No recorded requests yet.</div>` : ""}
    ${(usage.byModel || [])
      .map(
        (row) => `
      <div class="builder-actions-row" style="padding:8px 10px; border-bottom:1px solid var(--border-subtle); font-size:12.5px;">
        <div><strong>${escapeHtml(row.providerKey)} / ${escapeHtml(row.modelId)}</strong></div>
        <div>${row.requests} reqs • ${row.measuredInputTokens}/${row.measuredOutputTokens} tok • $${Number(
          row.estimatedCostUsd || 0
        ).toFixed(5)} est • ${row.avgLatencyMs}ms</div>
      </div>`
      )
      .join("")}
  `;
}

function renderConsoleOrganization(orgRes, logs) {
  const org = orgRes.organization || {};
  const settings = orgRes.settings || {};
  const container = document.getElementById("consoleTabOrganization");

  container.innerHTML = `
    <div class="select-card" style="margin-bottom:12px;">
      <div class="builder-actions-row">
        <div>
          <h4>${escapeHtml(org.name || "Zytherion Technologies")}</h4>
          <div class="pill-sub">${escapeHtml(org.tagline || "")} • Type: ${escapeHtml(org.type || "")} • Your Role: <strong>${escapeHtml(
    orgRes.membership?.role || "owner"
  )}</strong></div>
        </div>
        <span class="z-badge available">${escapeHtml(org.status || "active")}</span>
      </div>
      <div class="pill-sub">${escapeHtml(orgRes.experiences?.business?.collaborationFoundation?.note || "")}</div>
      <div class="switch-row-list">
        <label class="context-switch-row">
          <span>Organization Fallback Enabled</span>
          <span class="z-switch"><input type="checkbox" id="orgFallbackToggle" role="switch" ${
            settings.fallbackEnabled !== false ? "checked" : ""
          }><span class="z-switch-track"></span></span>
        </label>
        <label class="context-switch-row">
          <span>Allow External Web Search</span>
          <span class="z-switch"><input type="checkbox" id="orgWebSearchToggle" role="switch" ${
            settings.allowExternalWebSearch !== false ? "checked" : ""
          }><span class="z-switch-track"></span></span>
        </label>
        <label class="context-switch-row">
          <span>Allow Custom Agents</span>
          <span class="z-switch"><input type="checkbox" id="orgCustomAgentsToggle" role="switch" ${
            settings.allowCustomAgents !== false ? "checked" : ""
          }><span class="z-switch-track"></span></span>
        </label>
      </div>
      <button type="button" class="z-btn z-btn-sm z-btn-primary" id="saveOrgSettingsBtn" style="align-self:flex-end;">Save Org Policies</button>
    </div>
    <h4 style="margin-bottom:8px; font-size:13px;">Recent Administrative Audit Logs</h4>
    ${logs.length === 0 ? `<div class="z-empty">No audit logs yet.</div>` : ""}
    ${logs
      .slice(0, 20)
      .map(
        (l) => `
      <div style="padding:7px 10px; border-bottom:1px solid var(--border-subtle); font-size:12px;">
        <span class="z-badge">${escapeHtml(l.action)}</span>
        <span style="margin-left:6px;">${escapeHtml(l.summary)}</span>
        <span class="pill-sub" style="margin-left:6px;">(${escapeHtml(l.actorEmail || "system")} • ${new Date(
          l.createdAt
        ).toLocaleString()})</span>
      </div>`
      )
      .join("")}
  `;

  document.getElementById("saveOrgSettingsBtn").addEventListener("click", async () => {
    try {
      await apiJson("/api/org/settings", {
        method: "PUT",
        body: JSON.stringify({
          fallbackEnabled: document.getElementById("orgFallbackToggle").checked,
          allowExternalWebSearch: document.getElementById("orgWebSearchToggle").checked,
          allowCustomAgents: document.getElementById("orgCustomAgentsToggle").checked,
        }),
      });
      showToast("Organization settings saved", "success");
      await loadConsoleData();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

/* ================= CONTEXT, ATTACHMENTS & EXPORT ================= */
function populateContextModal() {
  const ctx = state.activeConversation?.contextSettings || {};
  document.getElementById("ctxProjectSelect").value = state.activeConversation?.projectId || state.selectedProjectId || "";
  document.getElementById("ctxHistoryRange").value = ctx.maxHistoryMessages || 16;
  document.getElementById("ctxHistoryVal").textContent = ctx.maxHistoryMessages || 16;
  document.getElementById("ctxTempRange").value = ctx.temperature ?? 0.6;
  document.getElementById("ctxTempVal").textContent = ctx.temperature ?? 0.6;
  document.getElementById("ctxWebSearchToggle").checked = ctx.includeWebSearch !== false;
  document.getElementById("ctxFallbackToggle").checked = ctx.fallbackEnabled !== false;

  const attBox = document.getElementById("convAttachmentsBox");
  if (!state.activeConversation) {
    attBox.textContent = "Select an active conversation to view attached files.";
  } else if (!state.attachments.length) {
    attBox.textContent = "No files attached in this conversation.";
  } else {
    attBox.innerHTML = state.attachments
      .map(
        (a) =>
          `<div class="builder-actions-row" style="padding:4px 0;">
            <span>${UI.iconSvg("paperclip", 12)} ${escapeHtml(a.filename)} (${escapeHtml(a.kind)} · ${Math.max(1, Math.round(a.sizeBytes / 1024))} KB)</span>
            <button type="button" class="z-btn z-btn-sm" data-copy-att="${escapeHtml(a.filename)}">Copy Name</button>
          </div>`
      )
      .join("");
    attBox.querySelectorAll("[data-copy-att]").forEach((btn) => {
      btn.addEventListener("click", () => UI.copyText(btn.dataset.copyAtt, btn, "Filename copied"));
    });
  }
}

async function saveContextSettings() {
  const projectId = document.getElementById("ctxProjectSelect").value || null;
  const contextSettings = {
    maxHistoryMessages: Number(document.getElementById("ctxHistoryRange").value),
    temperature: Number(document.getElementById("ctxTempRange").value),
    includeWebSearch: document.getElementById("ctxWebSearchToggle").checked,
    fallbackEnabled: document.getElementById("ctxFallbackToggle").checked,
  };
  try {
    if (state.activeConversation) {
      const res = await apiJson(`/api/conversations/${state.activeConversation.id}`, {
        method: "PATCH",
        body: JSON.stringify({ projectId, contextSettings }),
      });
      state.activeConversation = res.conversation;
    }
    state.selectedProjectId = projectId || "";
    updateManageProjectButton();
    updateProjectPill();
    closeModal("contextModal");
    showToast("Context settings applied", "success");
  } catch (err) {
    showToast(err.message || "Failed to update context settings", "error");
  }
}

function checkExportAllowed() {
  if (state.userSettings?.enableExport === false) {
    showToast("Conversation export is disabled in Settings → Data Controls.", "error");
    return false;
  }
  if (!state.messages.length) {
    showToast("No messages to export", "error");
    return false;
  }
  return true;
}

function exportAsJSON() {
  if (!checkExportAllowed()) return;
  const payload = {
    title: state.activeConversation?.title || "Zytherion Conversation",
    exportedAt: new Date().toISOString(),
    messages: state.messages,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  triggerDownload(blob, `zytherion-chat-${Date.now()}.json`);
}

function exportAsTXT() {
  if (!checkExportAllowed()) return;
  let txt = `ZYTHERION AI — ${state.activeConversation?.title || "Conversation"}\n\n`;
  state.messages.forEach((m, i) => {
    txt += `[${i + 1}] ${m.role.toUpperCase()}${m.modelId ? ` (${m.modelId})` : ""}\n${m.content}\n\n---\n\n`;
  });
  triggerDownload(new Blob([txt], { type: "text/plain" }), `zytherion-chat-${Date.now()}.txt`);
}

function exportAsPDF() {
  if (!checkExportAllowed()) return;
  if (typeof jspdf === "undefined" || !jspdf.jsPDF) {
    return showToast("PDF library still loading", "error");
  }
  const { jsPDF } = jspdf;
  const doc = new jsPDF();
  let y = 18;
  doc.setFontSize(14);
  doc.text(`Zytherion AI: ${state.activeConversation?.title || "Conversation"}`, 12, y);
  y += 10;
  doc.setFontSize(9.5);
  state.messages.forEach((m) => {
    if (y > 270) {
      doc.addPage();
      y = 18;
    }
    const header = `${m.role.toUpperCase()}${m.modelId ? ` [${m.modelId}]` : ""}:`;
    doc.setFont(undefined, "bold");
    doc.text(header, 12, y);
    y += 5;
    doc.setFont(undefined, "normal");
    const lines = doc.splitTextToSize(m.content || "", 185);
    doc.text(lines, 12, y);
    y += lines.length * 4.5 + 5;
  });
  doc.save(`zytherion-chat-${Date.now()}.pdf`);
}
window.exportAsJSON = exportAsJSON;
window.exportAsTXT = exportAsTXT;
window.exportAsPDF = exportAsPDF;

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ================= SAVED PROMPTS ================= */
function openPromptsModal() {
  renderSavedPrompts();
  openModal("promptsModal");
}

function renderSavedPrompts() {
  const list = document.getElementById("savedPromptsList");
  const q = state.promptSearchQuery.trim().toLowerCase();
  const filtered = state.savedPrompts.filter((p) =>
    !q ? true : `${p.title} ${p.content} ${p.category || ""}`.toLowerCase().includes(q)
  );

  if (!filtered.length) {
    list.innerHTML = `<div class="z-empty"><div class="z-empty-title">${
      q ? `No prompts matching "${escapeHtml(q)}"` : "No saved prompts yet"
    }</div></div>`;
    return;
  }

  list.innerHTML = "";
  for (const p of filtered) {
    const card = document.createElement("div");
    card.className = "select-card";
    card.innerHTML = `
      <div class="builder-actions-row">
        <strong>${UI.highlightHtml(p.title, q)}</strong>
        <div class="modal-inline-actions">
          <button type="button" class="z-btn z-btn-sm z-btn-primary" data-use>Use</button>
          <button type="button" class="z-icon-btn sm" data-menu aria-label="Prompt actions">${UI.iconSvg("more", 14)}</button>
        </div>
      </div>
      <div class="pill-sub">${UI.highlightHtml(p.content, q)}</div>
    `;

    const duplicatePrompt = async () => {
      try {
        const res = await apiJson("/api/user/prompts", {
          method: "POST",
          body: JSON.stringify({
            title: `Copy of ${p.title}`.slice(0, 80),
            content: p.content,
            category: p.category || "general",
            experienceMode: state.experienceMode,
          }),
        });
        state.savedPrompts = res.prompts || [];
        renderSavedPrompts();
        showToast(`Duplicated prompt '${p.title}'`, "success");
      } catch (err) {
        showToast(err.message || "Failed to duplicate prompt", "error");
      }
    };

    const deletePrompt = async () => {
      const ok = await UI.confirmDialog({
        title: `Delete Prompt '${p.title}'?`,
        message: "This saved prompt template will be removed permanently.",
        confirmLabel: "Delete Prompt",
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await apiJson(`/api/user/prompts/${encodeURIComponent(p.id)}`, { method: "DELETE" });
        state.savedPrompts = res.prompts || [];
        renderSavedPrompts();
        showToast("Prompt deleted", "success");
      } catch (err) {
        showToast(err.message || "Failed to delete prompt", "error");
      }
    };

    card.querySelector("[data-use]").addEventListener("click", () => {
      dom.userInput.value = p.content;
      dom.userInput.dispatchEvent(new Event("input"));
      closeModal("promptsModal");
      dom.userInput.focus();
    });

    card.querySelector("[data-menu]").addEventListener("click", (e) => {
      e.stopPropagation();
      UI.openContextMenu({
        anchorEl: e.currentTarget,
        items: [
          {
            label: "Insert into Composer",
            icon: "play",
            onSelect: () => {
              dom.userInput.value = p.content;
              dom.userInput.dispatchEvent(new Event("input"));
              closeModal("promptsModal");
              dom.userInput.focus();
            },
          },
          {
            label: "Copy Prompt Text",
            icon: "copy",
            onSelect: () => UI.copyText(p.content, null, "Prompt copied"),
          },
          { label: "Duplicate Prompt", icon: "duplicate", onSelect: duplicatePrompt },
          { separator: true },
          { label: "Delete Prompt", icon: "trash", danger: true, onSelect: deletePrompt },
        ],
      });
    });

    list.appendChild(card);
  }
}

async function createSavedPrompt() {
  const title = document.getElementById("newPromptTitle").value.trim();
  const content = document.getElementById("newPromptContent").value.trim();
  if (!title || !content) return showToast("Title and content required", "error");
  try {
    const res = await apiJson("/api/user/prompts", {
      method: "POST",
      body: JSON.stringify({ title, content, experienceMode: state.experienceMode }),
    });
    state.savedPrompts = res.prompts || [];
    document.getElementById("newPromptTitle").value = "";
    document.getElementById("newPromptContent").value = "";
    renderSavedPrompts();
    showToast("Prompt saved", "success");
  } catch (err) {
    showToast(err.message || "Failed to save prompt", "error");
  }
}
