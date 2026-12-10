const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const vm = require("vm");

function dispatchApp(app, method, urlPath) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = "127.0.0.1";
    socket.resume();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;
    req.headers = { host: "127.0.0.1" };

    const res = new http.ServerResponse(req);
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      res.emit("finish");
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        body: Buffer.concat(chunks).toString("utf8"),
      });
    };
    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      if (typeof encoding === "function") encoding();
      else if (typeof cb === "function") cb();
      return true;
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk && typeof chunk !== "function") {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      if (typeof chunk === "function") chunk();
      else if (typeof encoding === "function") encoding();
      else if (typeof cb === "function") cb();
      finish();
      return res;
    };
    res.on("error", reject);
    req.push(null);
    app(req, res);
  });
}

let testCompleted = false;
process.on("beforeExit", () => {
  if (!testCompleted) {
    console.error("FAIL: dashboard tests exited before async completion");
    process.exit(1);
  }
});

async function runDashboardTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zytherion-dash-test-"));
  const configEnv = require("../src/config/env");
  configEnv.nodeEnv = "test";
  configEnv.dataDir = tmpDir;
  configEnv.uploadsDir = path.join(tmpDir, "uploads");
  configEnv.mongoUri = "";
  configEnv.adminEmail = "founder@zytherion.ai";
  configEnv.hasExplicitAdminEmail = true;
  configEnv.adminUserId = "";

  const { initializeBackend, createApp } = require("../server");

  try {
    await initializeBackend();
    const app = createApp();

    // 1. Static asset serving & CSP checks via in-process Express dispatch
    for (const asset of [
      "/dashboard.html",
      "/dashboard.css",
      "/dashboard.js",
      "/",
      "/settings.html",
      "/profile.html",
      "/login.html",
      "/forgot-password.html",
      "/reset-password.html",
      "/zytherion-theme.css",
      "/workspace.css",
      "/account-pages.css",
      "/auth-pages.css",
    ]) {
      const res = await dispatchApp(app, "GET", asset);
      assert.strictEqual(res.status, 200, `Expected 200 for ${asset}`);
      const csp = String(res.headers["content-security-policy"] || "");
      assert(csp.includes("script-src 'self' https://cdnjs.cloudflare.com"), `Unexpected script-src CSP on ${asset}`);
      assert(csp.includes("style-src-elem 'self' https://fonts.googleapis.com"), `Unexpected style-src-elem CSP on ${asset}`);

      if (asset.endsWith(".html") || asset === "/") {
        assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(res.body), `${asset} must not contain inline <script>`);
        assert(!/\son(click|submit|change|keyup|input)=/i.test(res.body), `${asset} must not contain inline event handlers`);
        assert(!/<style\b/i.test(res.body), `${asset} must not contain inline <style>`);
      }
    }

    // 2. Dashboard HTML structure, brand, 6 nav views, header & telemetry controls
    const dashHtml = fs.readFileSync(path.join(__dirname, "..", "frontend", "dashboard.html"), "utf8");
    assert(dashHtml.includes("Zytherion AI"), "dashboard.html must include Zytherion AI brand");
    assert(dashHtml.includes("Intelligence. Without Limits."), "dashboard.html must include Zytherion tagline");
    assert(dashHtml.includes('href="zytherion-theme.css"'), "dashboard.html must load zytherion-theme.css");
    assert(dashHtml.includes('href="dashboard.css"'), "dashboard.html must load dashboard.css");
    assert(dashHtml.includes('src="dashboard.js"'), "dashboard.html must load dashboard.js");

    for (const view of ["overview", "models", "public-apis", "workflows", "projects", "activity", "settings"]) {
      assert(dashHtml.includes(`data-view="${view}"`), `Missing sidebar nav button for ${view}`);
      assert(dashHtml.includes(`id="view-${view}"`), `Missing section container for ${view}`);
    }
    for (const controlId of [
      "dashSearchInput",
      "dashNotifBtn",
      "dashNotifPanel",
      "dashProfileBtn",
      "dashProfileMenu",
      "overviewStatsGrid",
      "overviewChartContainer",
      "overviewSystemStatus",
      "modelsGrid",
      "modelSortSelect",
      "publicApiCategorySelect",
      "publicApiAuthSelect",
      "publicApiCorsSelect",
      "publicApisGrid",
      "publicApiDetailPanel",
      "workflowsGrid",
      "projectsGrid",
      "activityFeedList",
    ]) {
      assert(dashHtml.includes(`id="${controlId}"`), `Missing required dashboard control #${controlId}`);
    }

    // 3. Cross-page navigation links & clean auth HTML without inline style attrs
    for (const page of ["index.html", "settings.html", "profile.html", "login.html"]) {
      const html = fs.readFileSync(path.join(__dirname, "..", "frontend", page), "utf8");
      assert(html.includes('href="dashboard.html"'), `${page} must link to dashboard.html`);
    }
    for (const authPage of ["login.html", "forgot-password.html", "reset-password.html"]) {
      const html = fs.readFileSync(path.join(__dirname, "..", "frontend", authPage), "utf8");
      assert(!/\sstyle="/i.test(html), `${authPage} should avoid inline style attributes`);
    }

    // 4. Refined Zytherion Charcoal-Ink Unslop design tokens & anti-slop discipline
    const themeCss = fs.readFileSync(path.join(__dirname, "..", "frontend", "zytherion-theme.css"), "utf8");
    const dashCss = fs.readFileSync(path.join(__dirname, "..", "frontend", "dashboard.css"), "utf8");
    for (const color of ["#090B10", "#0D1017", "#131722", "#3478F6", "#37D5F2", "#F1F4FA"]) {
      assert(themeCss.includes(color), `zytherion-theme.css missing refined token color ${color}`);
    }
    for (const cssName of ["zytherion-theme.css", "dashboard.css", "workspace.css", "account-pages.css", "auth-pages.css"]) {
      const css = fs.readFileSync(path.join(__dirname, "..", "frontend", cssName), "utf8");
      assert(!/radial-gradient/i.test(css), `${cssName} must avoid radial-gradient background washes`);
      assert(!/transition:\s*all\b/i.test(css), `${cssName} must avoid transition: all`);
      assert(!/animate-pulse|animate-ping/i.test(css), `${cssName} must avoid pulsing animations`);
    }
    assert(dashCss.includes("overflow-x: hidden"), "dashboard.css must prevent horizontal overflow");
    assert(dashCss.includes("tabular-nums"), "dashboard.css must use tabular-nums for telemetry");
    assert(dashCss.includes("@media (max-width: 1100px)"), "dashboard.css missing tablet breakpoint");
    assert(dashCss.includes("@media (max-width: 820px)"), "dashboard.css missing mobile breakpoint");

    // 5. Dashboard JS syntax, SVG telemetry chart & honest live-vs-demo distinction
    const dashJs = fs.readFileSync(path.join(__dirname, "..", "frontend", "dashboard.js"), "utf8");
    new vm.Script(dashJs, { filename: "frontend/dashboard.js" });
    assert(dashJs.includes("/api/health"), "dashboard.js must query /api/health");
    assert(dashJs.includes("Demo Data"), "dashboard.js must explicitly label Demo Data");
    assert(dashJs.includes("Local Demo"), "dashboard.js must label workflow blueprints as Local Demo");
    assert(dashJs.includes("dash-chart-svg"), "dashboard.js must render the SVG telemetry chart");
    assert(dashJs.includes("Launch in Workspace"), "dashboard.js must wire workflow launch to workspace");
    assert(!dashJs.includes("/api/auth/logout"), "dashboard.js must not call non-existent /api/auth/logout endpoint");
    assert(dashJs.includes("hashchange"), "dashboard.js must handle hashchange navigation");
    assert(dashJs.includes("confirmDialog"), "dashboard.js sign-out must use confirmDialog");

    // 6. Workspace minimal UI & Public APIs integration checks
    const scriptJs = fs.readFileSync(path.join(__dirname, "..", "frontend", "script.js"), "utf8");
    new vm.Script(scriptJs, { filename: "frontend/script.js" });
    assert(!/📎|★/.test(scriptJs), "script.js must use monochrome SVG icons instead of decorative emojis");

    const indexHtml = fs.readFileSync(path.join(__dirname, "..", "frontend", "index.html"), "utf8");
    const workCss = fs.readFileSync(path.join(__dirname, "..", "frontend", "workspace.css"), "utf8");
    for (const removedId of [
      "expPersonalBtn",
      "expBusinessBtn",
      "openPromptsBtn",
      "openConsoleBtn",
      "openContextModalBtn",
      "quickPromptBtn",
      "char-count",
      "promptsModal",
      "consoleModal",
      "contextModal",
    ]) {
      assert(!indexHtml.includes(`id="${removedId}"`), `index.html must remove #${removedId}`);
    }
    assert(!indexHtml.includes("+ Attach File"), "Attach button must be symbol-only without '+ Attach File' text");
    assert(indexHtml.includes('id="attachFileBtn"') && indexHtml.includes('data-ui-icon="paperclip"'), "Attach button must use paperclip icon symbol");
    assert(indexHtml.includes('href="settings.html"') && indexHtml.includes('data-ui-icon="settings"'), "Settings button must use icon symbol");
    assert(indexHtml.includes('href="profile.html"') && indexHtml.includes('data-ui-icon="user"'), "Profile button must use icon symbol");
    assert(indexHtml.includes('id="sidebarResizer"') && indexHtml.includes('id="toggleSidebarDesktopBtn"'), "Workspace must support adjustable conversation list");
    const dockRule = workCss.match(/\.input-dock\s*\{[^}]*\}/);
    assert(dockRule && !/border-top\s*:/i.test(dockRule[0]), ".input-dock must not render a dividing border-top line");

    const pubCatRes = await dispatchApp(app, "GET", "/api/public-apis/categories");
    assert.strictEqual(pubCatRes.status, 200);
    const pubCatData = JSON.parse(pubCatRes.body);
    assert.strictEqual(pubCatData.source, "https://github.com/public-apis/public-apis");
    assert(pubCatData.totalEntries >= 2000, "Expected >= 2000 integrated public APIs");
    assert(pubCatData.categories.length >= 40, "Expected >= 40 public API categories");

    const pubSearchRes = await dispatchApp(app, "GET", "/api/public-apis?q=weather&https=true&limit=5");
    assert.strictEqual(pubSearchRes.status, 200);
    const pubSearchData = JSON.parse(pubSearchRes.body);
    assert(pubSearchData.entries.length > 0 && pubSearchData.entries.every((e) => e.https === true));

    // 7. Health endpoint sanity
    const healthRes = await dispatchApp(app, "GET", "/api/health");
    assert.strictEqual(healthRes.status, 200);
    const healthData = JSON.parse(healthRes.body);
    assert.strictEqual(healthData.tagline, "Intelligence. Without Limits.");

    console.log("PASS: Zytherion AI dashboard structure, CSP, Unslop tokens, JS syntax, and Express serving verified.");
    testCompleted = true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runDashboardTests().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
