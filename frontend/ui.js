// ============================================================================
// ZYTHERION AI — REUSABLE INTERACTION & UI PRIMITIVES
// CSP-compliant (zero inline script / zero inline handlers)
// ============================================================================
(function (global) {
  "use strict";

  const ICON_PATHS = {
    copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>',
    check: '<polyline points="20 6 9 17 4 12"></polyline>',
    edit: '<path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"></path>',
    trash: '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>',
    duplicate: '<rect x="8" y="8" width="13" height="13" rx="2"></rect><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"></path>',
    pin: '<path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path>',
    archive: '<rect x="2" y="4" width="20" height="5" rx="1"></rect><path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"></path><path d="M10 14h4"></path>',
    more: '<circle cx="12" cy="5" r="1.5"></circle><circle cx="12" cy="12" r="1.5"></circle><circle cx="12" cy="19" r="1.5"></circle>',
    refresh: '<polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>',
    search: '<circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>',
    close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>',
    menu: '<line x1="4" y1="7" x2="20" y2="7"></line><line x1="4" y1="12" x2="20" y2="12"></line><line x1="4" y1="17" x2="20" y2="17"></line>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>',
    eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line>',
    filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>',
    settings: '<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"></path>',
    plug: '<path d="M12 22v-5"></path><path d="M9 8V2"></path><path d="M15 8V2"></path><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"></path>',
    play: '<polygon points="5 3 19 12 5 21 5 3"></polygon>',
    paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>',
    arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline>',
    arrowUp: '<line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline>',
    arrowUpRight: '<line x1="7" y1="17" x2="17" y2="7"></line><polyline points="7 7 17 7 17 17"></polyline>',
    sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"></rect><line x1="9" y1="3" x2="9" y2="21"></line>',
    chevronRight: '<polyline points="9 18 15 12 9 6"></polyline>',
    overview: '<rect x="3" y="3" width="7" height="7" rx="1.5"></rect><rect x="14" y="3" width="7" height="7" rx="1.5"></rect><rect x="3" y="14" width="7" height="7" rx="1.5"></rect><rect x="14" y="14" width="7" height="7" rx="1.5"></rect>',
    cpu: '<rect x="5" y="5" width="14" height="14" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"></path>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 12 12 17 22 12"></polyline><polyline points="2 17 12 22 22 17"></polyline>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>',
    activity: '<polyline points="22 12 18 12 15 20 9 4 6 12 2 12"></polyline>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>',
    terminal: '<polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line>',
  };

  function iconSvg(name, size = 16) {
    const body = ICON_PATHS[name] || "";
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function highlightHtml(text, query) {
    const raw = String(text || "");
    const q = String(query || "").trim();
    if (!q) return escapeHtml(raw);
    const escapedQuery = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(${escapedQuery})`, "ig");
    return raw
      .split(regex)
      .map((part, idx) =>
        idx % 2 === 1 ? `<mark class="z-highlight">${escapeHtml(part)}</mark>` : escapeHtml(part)
      )
      .join("");
  }

  function ensureToastStack() {
    let stack = document.getElementById("zToastStack");
    if (!stack) {
      stack = document.createElement("div");
      stack.id = "zToastStack";
      stack.className = "z-toast-stack";
      stack.setAttribute("role", "status");
      stack.setAttribute("aria-live", "polite");
      document.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, opts = {}) {
    const options = typeof opts === "string" ? { type: opts } : opts || {};
    const {
      type = "info",
      duration = 4200,
      actionLabel = null,
      onAction = null,
    } = options;
    const stack = ensureToastStack();
    const el = document.createElement("div");
    el.className = `z-toast ${type === "error" ? "error" : type === "success" ? "success" : ""}`;

    const msgSpan = document.createElement("span");
    msgSpan.textContent = String(message || "");
    el.appendChild(msgSpan);

    let timer = null;
    const dismiss = () => {
      if (timer) clearTimeout(timer);
      el.remove();
    };

    if (actionLabel && typeof onAction === "function") {
      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "z-toast-action";
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener("click", async () => {
        actionBtn.disabled = true;
        try {
          await onAction();
        } finally {
          dismiss();
        }
      });
      el.appendChild(actionBtn);
    }

    stack.appendChild(el);
    timer = setTimeout(dismiss, duration);
    return { dismiss };
  }

  async function copyText(text, triggerEl = null, feedbackMsg = "Copied to clipboard") {
    const str = String(text ?? "");
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      try {
        const ta = document.createElement("textarea");
        ta.value = str;
        ta.setAttribute("readonly", "");
        ta.className = "sr-only";
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand("copy");
        ta.remove();
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      toast("Unable to access clipboard automatically.", { type: "error" });
      return false;
    }

    if (triggerEl) {
      const prevHtml = triggerEl.innerHTML;
      const labelSpan = triggerEl.querySelector("[data-copy-label]");
      if (labelSpan) {
        const prevLabel = labelSpan.textContent;
        labelSpan.textContent = "Copied";
        triggerEl.classList.add("is-copied");
        setTimeout(() => {
          labelSpan.textContent = prevLabel;
          triggerEl.classList.remove("is-copied");
        }, 1600);
      } else {
        triggerEl.innerHTML = `${iconSvg("check", 14)}<span>Copied</span>`;
        setTimeout(() => {
          triggerEl.innerHTML = prevHtml;
        }, 1600);
      }
    }
    if (feedbackMsg) {
      toast(feedbackMsg, { type: "success", duration: 2200 });
    }
    return true;
  }

  function confirmDialog({
    title = "Confirm Action",
    message = "Are you sure you want to proceed?",
    confirmLabel = "Confirm",
    cancelLabel = "Cancel",
    danger = false,
  } = {}) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const backdrop = document.createElement("div");
      backdrop.className = "z-dialog-backdrop";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");

      const box = document.createElement("div");
      box.className = `z-dialog ${danger ? "danger" : ""}`;
      box.innerHTML = `
        <h3 class="z-dialog-title">${escapeHtml(title)}</h3>
        <p class="z-dialog-desc">${escapeHtml(message)}</p>
        <div class="z-dialog-actions">
          <button type="button" class="z-btn" data-dialog-cancel>${escapeHtml(cancelLabel)}</button>
          <button type="button" class="z-btn ${danger ? "z-btn-danger" : "z-btn-primary"}" data-dialog-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      `;
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);

      const confirmBtn = box.querySelector("[data-dialog-confirm]");
      const cancelBtn = box.querySelector("[data-dialog-cancel]");

      const cleanup = (result) => {
        document.removeEventListener("keydown", onKey);
        backdrop.remove();
        if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
        resolve(result);
      };

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cleanup(false);
        }
      };

      cancelBtn.addEventListener("click", () => cleanup(false));
      confirmBtn.addEventListener("click", () => cleanup(true));
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) cleanup(false);
      });
      document.addEventListener("keydown", onKey);
      (danger ? cancelBtn : confirmBtn).focus();
    });
  }

  function promptDialog({
    title = "Edit Value",
    label = "Value",
    initialValue = "",
    placeholder = "",
    confirmLabel = "Save",
    cancelLabel = "Cancel",
  } = {}) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const backdrop = document.createElement("div");
      backdrop.className = "z-dialog-backdrop";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");

      const box = document.createElement("div");
      box.className = "z-dialog";
      box.innerHTML = `
        <h3 class="z-dialog-title">${escapeHtml(title)}</h3>
        <div>
          <label class="field-label">${escapeHtml(label)}</label>
          <input type="text" class="z-input" data-prompt-input placeholder="${escapeHtml(placeholder)}">
        </div>
        <div class="z-dialog-actions">
          <button type="button" class="z-btn" data-dialog-cancel>${escapeHtml(cancelLabel)}</button>
          <button type="button" class="z-btn z-btn-primary" data-dialog-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      `;
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);

      const input = box.querySelector("[data-prompt-input]");
      input.value = initialValue || "";
      const confirmBtn = box.querySelector("[data-dialog-confirm]");
      const cancelBtn = box.querySelector("[data-dialog-cancel]");

      const cleanup = (val) => {
        document.removeEventListener("keydown", onKey);
        backdrop.remove();
        if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
        resolve(val);
      };

      const submit = () => {
        const trimmed = input.value.trim();
        if (!trimmed) {
          input.classList.add("is-error");
          input.focus();
          return;
        }
        cleanup(trimmed);
      };

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cleanup(null);
        }
      };

      input.addEventListener("input", () => input.classList.remove("is-error"));
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      });
      cancelBtn.addEventListener("click", () => cleanup(null));
      confirmBtn.addEventListener("click", submit);
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) cleanup(null);
      });
      document.addEventListener("keydown", onKey);
      input.focus();
      input.select();
    });
  }

  let activeContextMenuCleanup = null;

  function closeContextMenu() {
    if (typeof activeContextMenuCleanup === "function") {
      activeContextMenuCleanup();
      activeContextMenuCleanup = null;
    }
  }

  function openContextMenu({ anchorEl = null, x = null, y = null, items = [] } = {}) {
    closeContextMenu();
    const validItems = items.filter(Boolean);
    if (!validItems.length) return;

    const prevFocus = document.activeElement;
    const menu = document.createElement("div");
    menu.className = "z-context-menu";
    menu.setAttribute("role", "menu");

    const focusableButtons = [];
    for (const item of validItems) {
      if (item.separator) {
        const sep = document.createElement("div");
        sep.className = "z-menu-sep";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `z-menu-item ${item.danger ? "danger" : ""}`;
      btn.setAttribute("role", "menuitem");
      btn.disabled = Boolean(item.disabled);
      btn.innerHTML = `${item.icon ? iconSvg(item.icon, 14) : ""}<span>${escapeHtml(item.label)}</span>`;
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        closeContextMenu();
        if (typeof item.onSelect === "function") {
          await item.onSelect();
        }
      });
      menu.appendChild(btn);
      if (!btn.disabled) focusableButtons.push(btn);
    }

    document.body.appendChild(menu);

    // Compute viewport-safe position
    const rect = menu.getBoundingClientRect();
    let left = x !== null ? x : 16;
    let top = y !== null ? y : 16;
    if (anchorEl) {
      const aRect = anchorEl.getBoundingClientRect();
      left = aRect.right - rect.width;
      top = aRect.bottom + 6;
      if (left < 8) left = aRect.left;
    }
    if (left + rect.width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - rect.width - 8);
    }
    if (top + rect.height > window.innerHeight - 8) {
      top = Math.max(8, (anchorEl ? anchorEl.getBoundingClientRect().top - rect.height - 6 : window.innerHeight - rect.height - 8));
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    const onOutsideClick = (e) => {
      if (!menu.contains(e.target) && (!anchorEl || !anchorEl.contains(e.target))) {
        closeContextMenu();
      }
    };

    const onKeyDown = (e) => {
      if (!focusableButtons.length) {
        if (e.key === "Escape") closeContextMenu();
        return;
      }
      const idx = focusableButtons.indexOf(document.activeElement);
      if (e.key === "Escape") {
        e.preventDefault();
        closeContextMenu();
        if (anchorEl && typeof anchorEl.focus === "function") anchorEl.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = focusableButtons[(idx + 1) % focusableButtons.length];
        next.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = focusableButtons[(idx - 1 + focusableButtons.length) % focusableButtons.length];
        prev.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        focusableButtons[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        focusableButtons[focusableButtons.length - 1].focus();
      }
    };

    const cleanup = () => {
      document.removeEventListener("mousedown", onOutsideClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", closeContextMenu);
      menu.remove();
      if (anchorEl) anchorEl.setAttribute("aria-expanded", "false");
    };

    activeContextMenuCleanup = cleanup;
    if (anchorEl) anchorEl.setAttribute("aria-expanded", "true");
    setTimeout(() => {
      document.addEventListener("mousedown", onOutsideClick, true);
      document.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("resize", closeContextMenu, { once: true });
    }, 0);

    if (focusableButtons.length) focusableButtons[0].focus();
    else if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
  }

  function wirePasswordToggles(root = document) {
    root.querySelectorAll("[data-toggle-password]").forEach((btn) => {
      if (btn.dataset.wired) return;
      btn.dataset.wired = "1";
      const targetId = btn.dataset.togglePassword;
      const input = document.getElementById(targetId);
      if (!input) return;
      btn.innerHTML = iconSvg("eye", 15);
      btn.setAttribute("aria-label", "Show password");
      btn.addEventListener("click", () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.innerHTML = iconSvg(show ? "eyeOff" : "eye", 15);
        btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      });
    });
  }

  function wireSearchFields(root = document) {
    root.querySelectorAll(".z-search-field").forEach((wrap) => {
      const input = wrap.querySelector("input");
      const clearBtn = wrap.querySelector(".z-search-clear");
      if (!input || !clearBtn || input.dataset.searchWired) return;
      input.dataset.searchWired = "1";
      const sync = () => wrap.classList.toggle("has-value", Boolean(input.value.trim()));
      input.addEventListener("input", sync);
      clearBtn.addEventListener("click", () => {
        input.value = "";
        sync();
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      });
      sync();
    });
  }

  global.ZytherionUI = {
    iconSvg,
    escapeHtml,
    highlightHtml,
    toast,
    copyText,
    confirmDialog,
    promptDialog,
    openContextMenu,
    closeContextMenu,
    wirePasswordToggles,
    wireSearchFields,
  };
})(window);
