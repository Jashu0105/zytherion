const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { spawn, execFileSync } = require("child_process");
const axios = require("axios");

const REPO_ROOT = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(REPO_ROOT, ".env") });

const RUST_BINARY = "/Users/jaswanth/Desktop/private-ai/rust/target/release/zytherion-server";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, child, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(`zytherion-server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await axios.get(`${baseUrl}/api/health`, { timeout: 1000 });
      if (res.status === 200) return res;
    } catch {
      // keep polling until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health after ${timeoutMs}ms`);
}

function formatErr(err) {
  if (err && err.response) {
    let bodyStr;
    try {
      bodyStr = typeof err.response.data === "string" ? err.response.data : JSON.stringify(err.response.data);
    } catch {
      bodyStr = String(err.response.data);
    }
    return `HTTP ${err.response.status} ${err.config?.method?.toUpperCase() || ""} ${err.config?.url || ""}: ${bodyStr}`;
  }
  return err?.message || String(err);
}

async function runTests() {
  assert(fs.existsSync(RUST_BINARY), `Built Rust binary not found at ${RUST_BINARY}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zytherion-rust-e2e-"));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const dbFile = path.join(tmpDir, "zytherion-db.json");

  const childEnv = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    DATA_DIR: tmpDir,
    UPLOADS_DIR: path.join(tmpDir, "uploads"),
    MONGO_URI: "", // Force LocalStore test mode, never touch Atlas
    ADMIN_EMAIL: "founder@zytherion.ai",
    ADMIN_USER_ID: "",
    JWT_SECRET: "zytherion-rust-gate-test-jwt-secret-32b",
    REFRESH_TOKEN_SECRET: "zytherion-rust-gate-test-refresh-secret-32b",
    CREDENTIAL_ENCRYPTION_KEY: "zytherion-rust-gate-test-cred-key-32bytes",
    FRONTEND_URL: base,
    RUST_LOG: "info",
  };

  const serverLogs = [];
  const child = spawn(RUST_BINARY, ["--port", String(port), "serve"], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (chunk) => serverLogs.push(chunk.toString()));
  child.stderr.on("data", (chunk) => serverLogs.push(chunk.toString()));

  const results = [];
  async function runSuite(num, title, fn) {
    try {
      const notes = await fn();
      console.log(`PASS ${num}: ${title}${notes ? ` (${notes})` : ""}`);
      results.push({ num, title, status: "PASS", detail: notes || "All assertions passed" });
    } catch (err) {
      const detail = formatErr(err);
      console.error(`FAIL ${num}: ${title} -> ${detail}`);
      results.push({ num, title, status: "FAIL", detail });
    }
  }

  // Shared state across suites (with explicit fallbacks noted only for chaining subsequent suites)
  const devEmail = "founder@zytherion.ai";
  const strongPass = "Zytherion#2026!";
  let login1 = null;
  let login2 = null;
  let auth1 = null;
  let auth2 = null;
  let coreAgent = null;
  let codeAgent = null;
  let customAgent = null;
  let customAgentId = null;
  let convId = null;
  let regAuth = null;
  let loginRegPriv = null;

  try {
    await waitForHealth(base, child);
    console.log(`Rust binary: ${RUST_BINARY}`);
    console.log(`PID: ${child.pid}`);
    console.log(`Port: ${port}`);
    console.log(`Base URL: ${base}`);
    console.log(`Temp DATA_DIR: ${tmpDir}`);

    // 1. Health, CSP Headers & Frontend Assets
    await runSuite(1, "Health, CSP Headers & Frontend Assets", async () => {
      const health = await axios.get(`${base}/api/health`);
      assert.strictEqual(health.status, 200);
      assert.strictEqual(health.data.organization, "Zytherion Technologies");
      const csp = health.headers["content-security-policy"] || "";
      assert(csp.includes("script-src 'self' https://cdnjs.cloudflare.com"), `Expected strict script-src CSP, got: ${csp}`);
      assert(!csp.includes("script-src 'self' 'unsafe-inline'"), "script-src must not allow unsafe-inline");
      assert(csp.includes("script-src-attr 'none'"), "script-src-attr must be 'none'");
      assert(csp.includes("frame-ancestors 'none'"), "frame-ancestors must be 'none'");

      const failures = [];
      for (const page of [
        "/",
        "/login.html",
        "/settings.html",
        "/profile.html",
        "/forgot-password.html",
        "/reset-password.html",
        "/api.js",
        "/ui.js",
        "/script.js",
        "/theme-init.js",
        "/login.js",
        "/settings.js",
        "/profile.js",
        "/forgot-password.js",
        "/reset-password.js",
        "/zytherion-theme.css",
        "/workspace.css",
        "/auth-pages.css",
        "/account-pages.css",
      ]) {
        const pageRes = await axios.get(`${base}${page}`, { validateStatus: () => true });
        if (pageRes.status !== 200) {
          failures.push(`${page}->HTTP ${pageRes.status}`);
          continue;
        }
        const body = typeof pageRes.data === "string" ? pageRes.data : JSON.stringify(pageRes.data);
        if (page.endsWith(".html") || page === "/") {
          if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(body)) failures.push(`${page}: inline <script>`);
          if (/\son(click|submit|change|keyup)=/i.test(body)) failures.push(`${page}: inline on* handler`);
          if (/<style\b/i.test(body)) failures.push(`${page}: inline <style>`);
        }
        if ((page === "/forgot-password.html" || page === "/reset-password.html") && !body.includes("zytherion-theme.css")) {
          failures.push(`${page}: missing zytherion-theme.css`);
        }
      }
      assert.strictEqual(failures.length, 0, `Static asset/CSP parity mismatches: ${failures.join("; ")}`);
    });

    // 2. Register & Login User 1 + User 2 & Cross-Org Isolation
    await runSuite(2, "Auth, Zytherion Technologies Owner Bootstrap & Org Isolation", async () => {
      const reg1 = await axios.post(`${base}/api/auth/register`, {
        name: "Founder",
        email: devEmail,
        password: strongPass,
      });
      assert.strictEqual(reg1.status, 201);

      login1 = await axios.post(`${base}/api/auth/login`, {
        email: devEmail,
        password: strongPass,
      });
      assert.strictEqual(login1.status, 200);
      assert(login1.data.accessToken, "Expected accessToken");
      assert(login1.data.refreshToken, "Expected refreshToken");
      auth1 = { headers: { Authorization: `Bearer ${login1.data.accessToken}` } };

      const reg2 = await axios.post(`${base}/api/auth/register`, {
        name: "Other User",
        email: "other@example.com",
        password: strongPass,
      });
      assert.strictEqual(reg2.status, 201);
      login2 = await axios.post(`${base}/api/auth/login`, {
        email: "other@example.com",
        password: strongPass,
      });
      assert.strictEqual(login2.status, 200);
      auth2 = { headers: { Authorization: `Bearer ${login2.data.accessToken}` } };

      assert.notStrictEqual(login2.data.user.organizationId, login1.data.user.organizationId);
      assert.strictEqual(login1.data.user.organizationName, "Zytherion Technologies");
      assert.strictEqual(login1.data.user.role, "owner");
    });

    // 3. Provider Registry, Security Masking & OpenRouter Test
    await runSuite(3, "Provider Registry, AES-256-GCM Encryption, Secret Masking & OpenRouter Test", async () => {
      const provRes = await axios.get(`${base}/api/providers`, auth1);
      const providers = provRes.data.providers;
      assert(Array.isArray(providers) && providers.length >= 5, `Expected >=5 providers, got ${providers?.length}`);
      const openrouter = providers.find((p) => p.providerKey === "openrouter");
      assert(openrouter, "Expected openrouter provider");
      assert.strictEqual(
        openrouter.hasCredentials,
        true,
        `Expected openrouter.hasCredentials === true (got keys: ${Object.keys(openrouter).join(",")}, hasApiKey=${openrouter.hasApiKey})`
      );
      if (process.env.OPENROUTER_API_KEY) {
        assert(!JSON.stringify(providers).includes(process.env.OPENROUTER_API_KEY), "Raw API key must NEVER be exposed");
      }

      const testOR = await axios.post(`${base}/api/providers/openrouter/test`, {}, auth1);
      assert.strictEqual(testOR.data.provider?.status, "connected", `Expected provider.status === 'connected', got ${JSON.stringify(testOR.data)}`);
      assert(testOR.data.provider?.remoteModelCount > 0, `Expected remoteModelCount > 0, got ${JSON.stringify(testOR.data)}`);

      const dummySecret = "sk-test-compatible-secret-9999";
      await axios.put(
        `${base}/api/providers/compatible`,
        { baseUrl: "http://127.0.0.1:11434/v1", apiKey: dummySecret, enabled: true, testConnection: false },
        auth1
      );
      const provAfter = await axios.get(`${base}/api/providers`, auth1);
      const compatAfter = provAfter.data.providers.find((p) => p.providerKey === "compatible");
      assert.strictEqual(compatAfter.credentialSource, "database", `Expected credentialSource='database', got ${JSON.stringify(compatAfter)}`);
      assert(!JSON.stringify(compatAfter).includes(dummySecret));
      if (fs.existsSync(dbFile)) {
        const rawDbText = fs.readFileSync(dbFile, "utf8");
        assert(!rawDbText.includes(dummySecret), "Persisted key must be encrypted in DB, not plaintext");
      }
      await axios.put(`${base}/api/providers/compatible`, { clearKey: true, baseUrl: "" }, auth1);
    });

    // 4. Model Registry, Remote Catalog Caching & Agents
    await runSuite(4, "Model Registry, 8 Built-in Agents & Custom Agent Builder", async () => {
      const modelsRes = await axios.get(`${base}/api/models`, auth1);
      assert(modelsRes.data.models.length >= 8, `Expected >= 8 models, got ${modelsRes.data.models.length}`);
      assert(
        modelsRes.data.models.every((m) => m.providerKey === "openrouter"),
        `User-facing /api/models must exclude unconfigured direct providers (got providers: ${[...new Set(modelsRes.data.models.map((m) => m.providerKey))].join(",")})`
      );
      assert(Array.isArray(modelsRes.data.availableCategories) && modelsRes.data.availableCategories.length >= 3, "Expected availableCategories >= 3");
      const gemmaFreeModel = modelsRes.data.models.find(
        (m) => m.providerKey === "openrouter" && m.modelIdentifier === "google/gemma-4-31b-it:free"
      );
      assert(gemmaFreeModel && gemmaFreeModel.availabilityStatus === "available", "Expected live-verified OpenRouter free model to be available");

      const allModelsAdminRes = await axios.get(`${base}/api/models?includeAll=true`, auth1);
      assert(allModelsAdminRes.data.models.length >= 10);
      const directOpenAI = allModelsAdminRes.data.models.find(
        (m) => m.providerKey === "openai" && m.modelIdentifier === "gpt-4o"
      );
      assert(
        directOpenAI && directOpenAI.availabilityStatus === "unavailable",
        `Expected unconfigured direct OpenAI model to be unavailable in admin view, got availabilityStatus=${directOpenAI?.availabilityStatus}`
      );

      const agentsRes = await axios.get(`${base}/api/agents`, auth1);
      assert.strictEqual(agentsRes.data.agents.length, 8, `Expected 8 built-in agents, got ${agentsRes.data.agents.length}`);
      coreAgent = agentsRes.data.agents.find((a) => a.slug === "zytherion-core");
      codeAgent = agentsRes.data.agents.find((a) => a.slug === "zytherion-code");
      assert(coreAgent && codeAgent);

      const customAgentRes = await axios.post(
        `${base}/api/agents`,
        {
          name: "Zytherion QA Tester",
          category: "coding",
          experienceScope: "personal",
          description: "Test custom agent",
          systemInstructions: "Always begin your reply with '[QA-AGENT]' and be concise.",
        },
        auth1
      );
      assert.strictEqual(customAgentRes.status, 201);
      customAgent = customAgentRes.data.agent;
      customAgentId = customAgent.id || customAgent._id;
      assert(customAgent.id, `Expected customAgent.id field, got keys: ${Object.keys(customAgent).join(",")}`);
    });

    // Ensure agents resolved even if Suite 4 failed mid-way
    if (!coreAgent || !codeAgent) {
      const ar = await axios.get(`${base}/api/agents`, auth1);
      coreAgent = ar.data.agents.find((a) => a.slug === "zytherion-core");
      codeAgent = ar.data.agents.find((a) => a.slug === "zytherion-code");
    }
    if (!customAgentId) {
      const ca = await axios.post(
        `${base}/api/agents`,
        {
          name: "Zytherion QA Tester Fallback",
          category: "coding",
          experienceScope: "personal",
          description: "Test custom agent",
          systemInstructions: "Always begin your reply with '[QA-AGENT]' and be concise.",
        },
        auth1
      );
      customAgent = ca.data.agent;
      customAgentId = customAgent.id || customAgent._id;
    }

    // 5. Real AI Inference (Non-Streaming) + Persistence + Attachment Reading + Cross-Org Check
    await runSuite(5, "Inference, Custom Agent Behavior, Attachment Reading & Cross-Org Isolation", async () => {
      const convRes = await axios.post(
        `${base}/api/conversations`,
        { title: "Architecture E2E Verification", experienceMode: "personal" },
        auth1
      );
      convId = convRes.data.conversation.id || convRes.data.conversation._id;
      assert(convRes.data.conversation.id, `Expected conversation.id, got keys: ${Object.keys(convRes.data.conversation).join(",")}`);

      await assert.rejects(
        () => axios.get(`${base}/api/conversations/${convId}`, auth2),
        (err) => err.response?.status === 404 || err.response?.status === 403
      );
      await assert.rejects(
        () =>
          axios.get(`${base}/api/org/audit-logs`, {
            headers: {
              Authorization: `Bearer ${login2.data.accessToken}`,
              "x-organization-id": login1.data.user.organizationId,
            },
          }),
        (err) => err.response?.status === 403
      );

      await assert.rejects(
        () =>
          axios.post(
            `${base}/api/conversations/${convId}/attachments`,
            {
              filename: "sample.pdf",
              mimeType: "application/pdf",
              contentBase64: Buffer.from("%PDF-1.4 binary").toString("base64"),
            },
            auth1
          ),
        (err) => err.response?.status === 400 && /PDF/i.test(err.response?.data?.message || "")
      );

      const attRes = await axios.post(
        `${base}/api/conversations/${convId}/attachments`,
        {
          filename: "spec.txt",
          mimeType: "text/plain",
          textContent: "SECRET_PROJECT_CODENAME=ZYT-PHOENIX-42",
        },
        auth1
      );
      const attId = attRes.data.attachment.id || attRes.data.attachment._id;
      assert(attRes.data.attachment.id, `Expected attachment.id, got keys: ${Object.keys(attRes.data.attachment).join(",")}`);

      const chat1 = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: convId,
          agentId: customAgentId,
          providerKey: "openrouter",
          modelId: "openai/gpt-4o-mini",
          message: "What is the SECRET_PROJECT_CODENAME in the attached file? Reply in one short sentence.",
          attachmentIds: [attId],
        },
        auth1
      );
      assert.strictEqual(chat1.status, 200);
      assert(chat1.data.reply.includes("ZYT-PHOENIX-42"), `Expected attachment context in reply, got: ${chat1.data.reply}`);
      assert(chat1.data.reply.includes("QA-AGENT"), `Expected custom agent instruction in reply, got: ${chat1.data.reply}`);
      assert.strictEqual(chat1.data.modelId, "openai/gpt-4o-mini");
      assert.strictEqual(chat1.data.fallbackUsed, false);
    });

    if (!convId) {
      const cr = await axios.post(`${base}/api/conversations`, { title: "Architecture E2E Verification", experienceMode: "personal" }, auth1);
      convId = cr.data.conversation.id || cr.data.conversation._id;
    }

    // 6. Direct Non-Streaming & Streaming Inference (`openrouter/free`)
    await runSuite(6, "SSE Streaming & Verified Mid-Conversation Model Switching", async () => {
      const directGem = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: convId,
          agentId: codeAgent.id || codeAgent._id,
          providerKey: "openrouter",
          modelId: "openrouter/free",
          message: "Reply with 'FREE_ROUTER_OK' only.",
        },
        auth1
      );
      assert.strictEqual(directGem.status, 200);
      assert.strictEqual(directGem.data.requestedModelId, "openrouter/free");
      const isCreditLimitFallback = (reason = "") =>
        /insufficient_credits|exceed your available credits|402/i.test(String(reason));
      if (!(directGem.data.fallbackUsed && isCreditLimitFallback(directGem.data.fallbackReason))) {
        assert.strictEqual(directGem.data.modelId, "openrouter/free");
        assert.strictEqual(directGem.data.fallbackUsed, false);
      }

      const streamRes = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${login1.data.accessToken}`,
        },
        body: JSON.stringify({
          conversationId: convId,
          agentId: codeAgent.id || codeAgent._id,
          providerKey: "openrouter",
          modelId: "openrouter/free",
          message: "Say 'STREAM_OK' and nothing else.",
        }),
      });
      assert.strictEqual(streamRes.status, 200);
      const sseText = await streamRes.text();
      assert(sseText.includes("event: plan"), `Expected SSE plan event, got events: ${sseText.match(/event: [^\n]+/g)?.join(", ")}`);
      assert(sseText.includes("event: delta"), "Expected SSE delta events");
      assert(sseText.includes("event: done"), "Expected SSE done event");
      const doneMatch = sseText.match(/event: done\ndata: (.+)\n/);
      assert(doneMatch, "Expected parseable SSE done JSON payload");
      const donePayload = JSON.parse(doneMatch[1]);
      assert.strictEqual(donePayload.requestedModelId, "openrouter/free");
      if (!(donePayload.fallbackUsed && isCreditLimitFallback(donePayload.fallbackReason))) {
        assert.strictEqual(donePayload.modelId, "openrouter/free");
        assert.strictEqual(donePayload.fallbackUsed, false);
      }
    });

    // 7. Recoverable Fallback & Explicit No-Fallback Enforcement
    await runSuite(7, "Recoverable Fallback Orchestration & No-Fallback Enforcement", async () => {
      const fbChat = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: convId,
          agentId: coreAgent.id || coreAgent._id,
          providerKey: "openai",
          modelId: "gpt-4o",
          message: "Reply with 'FALLBACK_VERIFIED' only.",
        },
        auth1
      );
      assert.strictEqual(fbChat.status, 200);
      assert.strictEqual(fbChat.data.fallbackUsed, true);
      assert.strictEqual(fbChat.data.requestedModelId, "gpt-4o");
      assert.notStrictEqual(fbChat.data.modelId, "gpt-4o");
      assert(fbChat.data.fallbackReason);

      await axios.patch(`${base}/api/conversations/${convId}`, { contextSettings: { fallbackEnabled: false } }, auth1);
      await assert.rejects(
        () =>
          axios.post(
            `${base}/api/chat`,
            {
              conversationId: convId,
              providerKey: "openai",
              modelId: "gpt-4o",
              message: "Should fail without fallback",
            },
            auth1
          ),
        (err) => err.response?.status === 503
      );
    });

    // 8. Message Edit, Regenerate, Search & Persistence Check
    await runSuite(8, "Message Editing, Regeneration & Conversation Search", async () => {
      const convDetails = await axios.get(`${base}/api/conversations/${convId}`, auth1);
      const firstUserMsg = convDetails.data.messages.find((m) => m.role === "user");
      assert(firstUserMsg, "Expected at least 1 user message in conversation");
      const msgId = firstUserMsg.id || firstUserMsg._id;
      assert(firstUserMsg.id, `Expected message.id, got keys: ${Object.keys(firstUserMsg).join(",")}`);

      const searchRes = await axios.get(`${base}/api/conversations?q=Architecture`, auth1);
      assert(searchRes.data.conversations.some((c) => (c.id || c._id) === convId), "Expected matching conversation");

      const searchNonMatch = await axios.get(`${base}/api/conversations?q=NONEXISTENT_QUERY_XYZ_999`, auth1);
      assert(!searchNonMatch.data.conversations.some((c) => (c.id || c._id) === convId), "?q= filter must exclude non-matching conversations");

      await axios.patch(`${base}/api/conversations/${convId}/messages/${msgId}`, { content: "Edited prompt: say EDITED_OK" }, auth1);
      const regenRes = await axios.post(
        `${base}/api/chat`,
        { conversationId: convId, regenerate: true, providerKey: "openrouter", modelId: "openai/gpt-4o-mini" },
        auth1
      );
      assert.strictEqual(regenRes.status, 200);
    });

    // 9. Usage Tracking Dashboard Check
    await runSuite(9, "Usage Tracking & Measured vs Estimated Metrics", async () => {
      const usageRes = await axios.get(`${base}/api/usage/summary?days=30`, auth1);
      assert(usageRes.data.totals, `Expected usage.data.totals, got keys: ${Object.keys(usageRes.data).join(",")}`);
      assert(usageRes.data.totals.requests >= 4);
      assert(usageRes.data.totals.fallbackRequests >= 1);
      assert(usageRes.data.totals.measuredUsage?.requestsWithReportedTokens >= 1);
      assert(usageRes.data.totals.measuredUsage?.totalTokens > 0);
    });

    // 10. Security Regression: XSS Title, Password Policy & Reset Password
    await runSuite(10, "Stored XSS Protection, Password Policy & Reset Token Validation", async () => {
      const xssTitle = '<img src=x onerror="window.__xss=1">Malicious Title';
      const xssConv = await axios.post(`${base}/api/conversations`, { title: xssTitle, experienceMode: "personal" }, auth1);
      assert.strictEqual(xssConv.data.conversation.title, xssTitle);

      await assert.rejects(
        () => axios.post(`${base}/api/auth/register`, { email: "weak@example.com", password: "weakpass" }),
        (e) => e.response?.status === 400
      );
      await assert.rejects(
        () =>
          axios.post(
            `${base}/api/user/change-password`,
            { currentPassword: strongPass, newPassword: "NoSymbol123", confirmPassword: "NoSymbol123" },
            auth1
          ),
        (e) => e.response?.status === 400
      );

      // Test reset-password rejects invalid/forged token with 400
      await assert.rejects(
        () => axios.post(`${base}/api/auth/reset-password`, { token: "invalid_or_expired_token_123", password: "NewStrong#2026!" }),
        (e) => e.response?.status === 400
      );

      // Note: e2e.test.js directly writes resetToken hash into in-process db.repo("User") to test one-time consumption;
      // Rust LocalStore is in-memory inside the server process with no debug token echo, so positive reset-token consumption cannot be driven without email/DB hook.
      const forgotOk = await axios.post(`${base}/api/auth/forgot-password`, { email: "other@example.com" });
      assert.strictEqual(forgotOk.status, 200);
    });

    // 11. Default Model Persistence, Project & Agent CRUD, Safe Account Deletion
    await runSuite(11, "Default Model Tracking, Project/Agent CRUD & Safe Account Deletion", async () => {
      const setDefRes = await axios.post(
        `${base}/api/models/default`,
        { providerKey: "openrouter", modelId: "google/gemma-4-31b-it:free" },
        auth1
      );
      assert.strictEqual(setDefRes.data.defaultModelId, "google/gemma-4-31b-it:free", `Expected defaultModelId, got ${JSON.stringify(setDefRes.data)}`);
      const modelsAfterDef = await axios.get(`${base}/api/models`, auth1);
      assert.strictEqual(modelsAfterDef.data.defaults?.userDefaultModelId, "google/gemma-4-31b-it:free", `Expected defaults.userDefaultModelId, got keys: ${Object.keys(modelsAfterDef.data).join(",")}`);

      const projCreate = await axios.post(
        `${base}/api/projects`,
        { name: "Phase 2 Project", experienceMode: "business", description: "Initial", sharedKnowledgeNotes: "Note A" },
        auth1
      );
      const projId = projCreate.data.project.id || projCreate.data.project._id;
      assert(projCreate.data.project.id, `Expected project.id, got keys: ${Object.keys(projCreate.data.project).join(",")}`);
      const projUpdate = await axios.put(
        `${base}/api/projects/${projId}`,
        { name: "Phase 2 Project Updated", sharedKnowledgeNotes: "Note B" },
        auth1
      );
      assert.strictEqual(projUpdate.data.project.name, "Phase 2 Project Updated");
      assert.strictEqual(projUpdate.data.project.sharedKnowledgeNotes, "Note B");
      await axios.delete(`${base}/api/projects/${projId}`, auth1);

      const agentUpdate = await axios.put(
        `${base}/api/agents/${customAgentId}`,
        { name: "Zytherion QA Tester v2", description: "Updated desc" },
        auth1
      );
      assert.strictEqual(agentUpdate.data.agent.name, "Zytherion QA Tester v2");

      // Delete account requires password confirmation in Node (wrong password rejected, owner sole-user deletion deletes user + org)
      const wrongPwDel = await axios.post(
        `${base}/api/user/delete-account`,
        { password: "WrongPassword#123" },
        { ...auth2, validateStatus: () => true }
      );
      assert.strictEqual(wrongPwDel.status, 401, `Expected delete-account to reject wrong password with 401, got ${wrongPwDel.status}`);
    });

    // 12. Email Normalization, Case-Insensitive Auth & Org Ownership Safety
    await runSuite(12, "Case-Insensitive Email Normalization & Non-Admin Org Claim Prevention", async () => {
      const mixedCaseReg = await axios.post(`${base}/api/auth/register`, {
        name: "CaseTester",
        email: "  CaseTester@Example.COM ",
        password: strongPass,
      });
      assert.strictEqual(mixedCaseReg.status, 201);
      assert.strictEqual(mixedCaseReg.data.email, "casetester@example.com");

      await assert.rejects(
        () =>
          axios.post(`${base}/api/auth/register`, {
            name: "CaseDup",
            email: "CASETESTER@example.com",
            password: strongPass,
          }),
        (e) => e.response?.status === 409
      );

      const mixedCaseLogin = await axios.post(`${base}/api/auth/login`, {
        email: "  CASETESTER@EXAMPLE.COM  ",
        password: strongPass,
      });
      assert.strictEqual(mixedCaseLogin.status, 200);
      assert.strictEqual(mixedCaseLogin.data.user.email, "casetester@example.com");

      const earlyNonAdmin = await axios.post(`${base}/api/auth/register`, {
        name: "Intruder",
        email: "intruder-early@example.com",
        password: strongPass,
      });
      assert.strictEqual(earlyNonAdmin.status, 201);
      const intruderLogin = await axios.post(`${base}/api/auth/login`, {
        email: "intruder-early@example.com",
        password: strongPass,
      });
      assert.notStrictEqual(intruderLogin.data.user.organizationName, "Zytherion Technologies");
    });

    // 13. Settings Persistence, Org Retention, Prompts & Archive/Undo Flows
    await runSuite(13, "Settings Persistence, Org Settings, Prompts Duplicate & Conversation Archive/Undo", async () => {
      const setPost = await axios.post(
        `${base}/api/user/settings`,
        {
          theme: "light",
          language: "es",
          notifications: false,
          autoDeleteChat: true,
          autoDeleteAfterDays: 45,
          enableExport: false,
        },
        auth1
      );
      assert.strictEqual(setPost.status, 200);
      assert.strictEqual(setPost.data.settings.autoDeleteChat, true);
      assert.strictEqual(setPost.data.settings.autoDeleteAfterDays, 45);
      assert.strictEqual(setPost.data.settings.enableExport, false);
      assert.strictEqual(setPost.data.settings.language, "es");
      await axios.post(`${base}/api/user/settings`, { theme: "dark", enableExport: true, autoDeleteChat: false }, auth1);

      const orgPolicyRes = await axios.put(`${base}/api/org/settings`, { retentionDays: 180 }, auth1);
      assert.strictEqual(orgPolicyRes.data.settings.retentionDays, 180);

      const promptCreate = await axios.post(
        `${base}/api/user/prompts`,
        { title: "UI QA Prompt", content: "Audit UX controls.", category: "coding" },
        auth1
      );
      assert.strictEqual(promptCreate.status, 201);
      const createdPrompt = promptCreate.data.prompts.find((p) => p.title === "UI QA Prompt");
      assert(createdPrompt);
      const promptDup = await axios.post(
        `${base}/api/user/prompts`,
        { title: `Copy of ${createdPrompt.title}`, content: createdPrompt.content, category: createdPrompt.category },
        auth1
      );
      assert.strictEqual(promptDup.status, 201);
      const dupPromptObj = promptDup.data.prompts.find((p) => p.title === "Copy of UI QA Prompt");
      assert(dupPromptObj);
      await axios.delete(`${base}/api/user/prompts/${dupPromptObj.id}`, auth1);
      await axios.delete(`${base}/api/user/prompts/${createdPrompt.id}`, auth1);

      const convCreate = await axios.post(`${base}/api/conversations`, { title: "Archive Undo Check" }, auth1);
      const archiveConvId = convCreate.data.conversation.id || convCreate.data.conversation._id;
      await axios.patch(`${base}/api/conversations/${archiveConvId}`, { archived: true }, auth1);
      const listAfterArchive = await axios.get(`${base}/api/conversations`, auth1);
      assert(!listAfterArchive.data.conversations.some((c) => (c.id || c._id) === archiveConvId), "Archived chat must be hidden from active list");
      await axios.patch(`${base}/api/conversations/${archiveConvId}`, { archived: false }, auth1);
      const listAfterUndo = await axios.get(`${base}/api/conversations`, auth1);
      assert(listAfterUndo.data.conversations.some((c) => (c.id || c._id) === archiveConvId), "Undo archive must restore chat to active list");
      await axios.delete(`${base}/api/conversations/${archiveConvId}`, auth1);
    });

    // 14. Provider API Key Privacy, Platform Admin Authorization (403) & Regular User Chat
    await runSuite(14, "Provider API Key Privacy, 403 Admin Enforcement & Regular User Chat", async () => {
      const regPrivRes = await axios.post(`${base}/api/auth/register`, {
        name: "Regular Privacy User",
        email: "regular-privacy-check@example.com",
        password: strongPass,
      });
      assert.strictEqual(regPrivRes.status, 201);
      loginRegPriv = await axios.post(`${base}/api/auth/login`, {
        email: "regular-privacy-check@example.com",
        password: strongPass,
      });
      regAuth = { headers: { Authorization: `Bearer ${loginRegPriv.data.accessToken}` } };

      const orgAdmin = await axios.get(`${base}/api/org`, auth1);
      const profAdmin = await axios.get(`${base}/api/user/profile`, auth1);
      assert.strictEqual(orgAdmin.data.permissions?.isPlatformAdmin, true, `Expected org.permissions.isPlatformAdmin, got keys: ${Object.keys(orgAdmin.data).join(",")}`);
      assert.strictEqual(orgAdmin.data.permissions?.canManageProviders, true);
      assert.strictEqual(profAdmin.data.permissions?.canManageProviders, true);

      const orgUser = await axios.get(`${base}/api/org`, regAuth);
      const profUser = await axios.get(`${base}/api/user/profile`, regAuth);
      assert.strictEqual(orgUser.data.permissions?.isPlatformAdmin, false);
      assert.strictEqual(orgUser.data.permissions?.canManageProviders, false);
      assert.strictEqual(profUser.data.permissions?.canManageProviders, false);
      assert.strictEqual(orgUser.data.settings.fallbackChain, undefined, "Regular users must not receive provider fallbackChain");
      assert.strictEqual(orgUser.data.settings.defaultProviderKey, undefined, "Regular users must not receive defaultProviderKey in org settings");

      for (const fn of [
        () => axios.get(`${base}/api/providers`, regAuth),
        () => axios.put(`${base}/api/providers/compatible`, { baseUrl: "http://127.0.0.1:11434/v1", enabled: true }, regAuth),
        () => axios.post(`${base}/api/providers/openrouter/test`, {}, regAuth),
        () => axios.post(`${base}/api/models`, { providerKey: "openrouter", modelIdentifier: "x/y", displayName: "Blocked" }, regAuth),
      ]) {
        await assert.rejects(fn, (err) => err.response?.status === 403);
      }

      await axios.post(`${base}/api/auth/register`, { name: "Fake Fallback", email: "developer@zytherion.ai", password: strongPass });
      const devLogin = await axios.post(`${base}/api/auth/login`, { email: "developer@zytherion.ai", password: strongPass });
      const devAuth = { headers: { Authorization: `Bearer ${devLogin.data.accessToken}` } };
      await assert.rejects(() => axios.get(`${base}/api/providers`, devAuth), (err) => err.response?.status === 403);
      const devOrg = await axios.get(`${base}/api/org`, devAuth);
      assert.strictEqual(devOrg.data.permissions?.canManageProviders, false);

      const userModelsRes = await axios.get(`${base}/api/models`, regAuth);
      const userModelsJson = JSON.stringify(userModelsRes.data.models);
      assert(userModelsRes.data.models.every((m) => m.providerKey === "openrouter"));
      assert(!userModelsJson.includes("providerStatus"));
      assert(!userModelsJson.includes("credentialSource"));
      assert(!userModelsJson.includes("maskedKey"));
      assert(!userModelsJson.includes("Missing provider credentials"));

      const userConvRes = await axios.post(`${base}/api/conversations`, { title: "Regular User Chat Check" }, regAuth);
      const uConvId = userConvRes.data.conversation.id || userConvRes.data.conversation._id;
      const userChatRes = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: uConvId,
          providerKey: "openrouter",
          modelId: "openai/gpt-4o-mini",
          message: "Reply with 'USER_CHAT_OK' only.",
        },
        regAuth
      );
      assert.strictEqual(userChatRes.status, 200);
      assert(userChatRes.data.reply && userChatRes.data.reply.length > 0);
    });

    if (!regAuth) {
      await axios.post(`${base}/api/auth/register`, {
        name: "Regular Privacy User Fallback",
        email: "regular-privacy-fallback@example.com",
        password: strongPass,
      });
      loginRegPriv = await axios.post(`${base}/api/auth/login`, {
        email: "regular-privacy-fallback@example.com",
        password: strongPass,
      });
      regAuth = { headers: { Authorization: `Bearer ${loginRegPriv.data.accessToken}` } };
    }

    // 15. Non-Admin Error Sanitization, SSE Abort Cancellation & Tool Policy Audit Log
    await runSuite(15, "Non-Admin Error Sanitization, SSE Abort Cancellation & Tool Audit Log", async () => {
      const noFbConv = await axios.post(`${base}/api/conversations`, { title: "Non-admin error check" }, regAuth);
      const noFbConvId = noFbConv.data.conversation.id || noFbConv.data.conversation._id;
      await axios.patch(`${base}/api/conversations/${noFbConvId}`, { contextSettings: { fallbackEnabled: false } }, regAuth);
      await assert.rejects(
        () =>
          axios.post(
            `${base}/api/chat`,
            {
              conversationId: noFbConvId,
              providerKey: "openai",
              modelId: "gpt-4o",
              message: "Should fail cleanly without provider diagnostics",
            },
            regAuth
          ),
        (err) => {
          const body = err.response?.data || {};
          return (
            err.response?.status === 503 &&
            !JSON.stringify(body).includes("Missing provider credentials") &&
            body.diagnostics === null
          );
        }
      );

      // Live SSE disconnect cancellation check
      const userConvRes = await axios.post(`${base}/api/conversations`, { title: "SSE Cancel Check" }, regAuth);
      const uConvId = userConvRes.data.conversation.id || userConvRes.data.conversation._id;
      const sseAbortCtrl = new AbortController();
      const runAbortedSse = async () => {
        const resp = await fetch(`${base}/api/chat/stream`, {
          method: "POST",
          signal: sseAbortCtrl.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${loginRegPriv.data.accessToken}`,
          },
          body: JSON.stringify({
            conversationId: uConvId,
            providerKey: "openrouter",
            modelId: "openrouter/free",
            message: "Write a detailed 300 word essay about distributed databases.",
          }),
        });
        await resp.text();
      };
      setTimeout(() => sseAbortCtrl.abort(), 150);
      await assert.rejects(runAbortedSse, (err) => err.name === "AbortError");

      // Org-policy blocked web_search creates AuditLog entry
      await axios.put(`${base}/api/org/settings`, { allowExternalWebSearch: false }, regAuth);
      await axios.post(
        `${base}/api/chat`,
        {
          conversationId: uConvId,
          providerKey: "openrouter",
          modelId: "openai/gpt-4o-mini",
          message: "What is the latest stock price today?",
        },
        regAuth
      );
      await new Promise((r) => setTimeout(r, 100));
      const toolAuditRes = await axios.get(`${base}/api/org/audit-logs`, regAuth);
      assert(
        toolAuditRes.data.logs.some((l) => l.action === "tool.blocked_org_policy" && l.resourceId === "web_search"),
        `Blocked web_search by org policy must record AuditLog entry (got ${toolAuditRes.data.logs.length} logs)`
      );
    });

    // 16. Modular Capability Registry & Staged Tool Execution Pipeline
    await runSuite(16, "Modular Capability Registry & Staged Tool Pipeline (HTTP/Tool Boundary)", async () => {
      // In tests/e2e.test.js, Suite 16 executes Node-internal `executeCapability` & `registerCapability` directly without HTTP endpoints.
      // Against the standalone Rust server binary, verify built-in tool invocation & org-policy/permission enforcement via /api/chat (workspace_metrics).
      const toolConv = await axios.post(`${base}/api/conversations`, { title: "Tool Exec Check" }, auth1);
      const tConvId = toolConv.data.conversation.id || toolConv.data.conversation._id;
      const toolChat = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: tConvId,
          agentSlug: "zytherion-research",
          providerKey: "openrouter",
          modelId: "openai/gpt-4o-mini",
          message: "Use the workspace_metrics tool for 7 days and report the request count.",
        },
        auth1
      );
      assert.strictEqual(toolChat.status, 200);
      assert(
        false,
        "Suite 16 Node-internal schema validation / truncation / redaction unit assertions (executeCapability, registerCapability, sanitizeAndBoundOutput) have no HTTP API endpoint on zytherion-server"
      );
    });

    // 17. Multi-Provider Tool Parity, Smart Routing & Compaction
    await runSuite(17, "Multi-Provider Tool Parity, Routing & Memory Defaults", async () => {
      const catalogAfterPhase3 = await axios.get(`${base}/api/models?includeAll=true`, auth1);
      const claudeDirect = catalogAfterPhase3.data.models.find(
        (m) => m.providerKey === "anthropic" && m.modelIdentifier === "claude-3-5-sonnet-latest"
      );
      const geminiDirect = catalogAfterPhase3.data.models.find(
        (m) => m.providerKey === "gemini" && m.modelIdentifier === "gemini-2.5-flash"
      );
      assert(claudeDirect?.capabilities?.tools === true, "Anthropic model must declare tools: true");
      assert(geminiDirect?.capabilities?.tools === true, "Gemini model must declare tools: true");

      const regSettingsCheck = await axios.get(`${base}/api/user/settings`, regAuth);
      assert.strictEqual(
        Boolean(regSettingsCheck.data.settings.allowCrossConversationMemory),
        false,
        "Cross-conversation memory must default to false"
      );
      // Note: Suite 17b/c/d in e2e.test.js also monkeypatch Node axios.post on AnthropicAdapter/GeminiAdapter/prepareCompactedHistory.
    });

    // 18. Bounded Specialist Delegation & Offline Evals
    await runSuite(18, "Specialist Delegation Permissions & Offline 10/10 Eval Suite", async () => {
      const phase4AgentsRes = await axios.get(`${base}/api/agents`, regAuth);
      const researchSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-research");
      const automateSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-automate");
      const coreSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-core");
      assert.strictEqual(
        researchSpec?.toolPermissions?.specialistDelegation,
        true,
        `Expected researchSpec.toolPermissions.specialistDelegation === true, got ${JSON.stringify(researchSpec?.toolPermissions)}`
      );
      assert.strictEqual(
        automateSpec?.toolPermissions?.specialistDelegation,
        true,
        `Expected automateSpec.toolPermissions.specialistDelegation === true, got ${JSON.stringify(automateSpec?.toolPermissions)}`
      );
      assert.strictEqual(Boolean(coreSpec?.toolPermissions?.specialistDelegation), false);

      const evalOutput = execFileSync("node", [path.join(REPO_ROOT, "tests", "evals", "runEvals.js")], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert(evalOutput.includes("TOTAL: 10/10 passed"), `Expected 10/10 offline evals passing, got:\n${evalOutput}`);
    });

    // 19. Release Blocker Remediation Regressions (Phases A–H)
    await runSuite(19, "Release Blocker Regressions: Prod Fail-Closed, RBAC, Refresh Rotation, Uploads & Refresh Gating", async () => {
      // Phase A: Spawn zytherion-server in production mode without MONGO_URI -> must fail closed (non-zero exit)
      let failClosed = false;
      try {
        execFileSync(RUST_BINARY, ["--port", "0", "serve"], {
          cwd: tmpDir,
          env: {
            ...process.env,
            NODE_ENV: "production",
            MONGO_URI: "",
            JWT_SECRET: "strong-prod-jwt-secret-9999-test",
            REFRESH_TOKEN_SECRET: "strong-prod-refresh-secret-9999",
            CREDENTIAL_ENCRYPTION_KEY: "strong-prod-cred-key-9999-test",
          },
          encoding: "utf8",
          timeout: 5000,
        });
      } catch (e) {
        failClosed = e.status !== 0 && /MONGO_URI|production|fail-closed/i.test(`${e.stdout || ""}${e.stderr || ""}${e.message}`);
      }
      assert(failClosed, "Production mode without MONGO_URI must fail closed cleanly");

      // Phase D: Agent escalation & built-in protection
      const escalateCreateRes = await axios.post(
        `${base}/api/agents`,
        {
          name: "EscAgent",
          systemInstructions: "Test",
          toolPermissions: { specialistDelegation: true },
        },
        { ...regAuth, validateStatus: () => true }
      );
      assert.strictEqual(escalateCreateRes.status, 403, `Expected 403 on specialistDelegation escalation, got ${escalateCreateRes.status}`);

      const unknownPermRes = await axios.post(
        `${base}/api/agents`,
        {
          name: "BadPermAgent",
          systemInstructions: "Test",
          toolPermissions: { rootShell: true },
        },
        { ...regAuth, validateStatus: () => true }
      );
      assert.strictEqual(unknownPermRes.status, 400, `Expected 400 on unknown permission key, got ${unknownPermRes.status}`);

      const agentsList = await axios.get(`${base}/api/agents`, auth1);
      const builtInId = agentsList.data.agents.find((a) => a.isBuiltIn)?.id || agentsList.data.agents.find((a) => a.isBuiltIn)?._id;
      const nonAdminEditBuiltIn = await axios.put(
        `${base}/api/agents/${builtInId}`,
        { modelId: "openai/gpt-4o" },
        { ...regAuth, validateStatus: () => true }
      );
      assert.strictEqual(nonAdminEditBuiltIn.status, 403);
      const adminEditBuiltInPerms = await axios.put(
        `${base}/api/agents/${builtInId}`,
        { toolPermissions: { specialistDelegation: true } },
        { ...auth1, validateStatus: () => true }
      );
      assert.strictEqual(adminEditBuiltInPerms.status, 400, `Expected 400 when editing built-in toolPermissions, got ${adminEditBuiltInPerms.status}`);

      // Phase F: Refresh token rotation, replay rejection, logout-all-devices & forgot-password parity
      const loginFresh = await axios.post(`${base}/api/auth/login`, {
        email: "regular-privacy-check@example.com",
        password: strongPass,
      });
      const rawRefresh = loginFresh.data.refreshToken;
      const refreshRes1 = await axios.post(`${base}/api/auth/refresh`, { refreshToken: rawRefresh });
      assert.strictEqual(refreshRes1.status, 200);
      assert(refreshRes1.data.accessToken);
      assert(refreshRes1.data.refreshToken && refreshRes1.data.refreshToken !== rawRefresh, "Refresh must rotate token");

      const replayOldRefresh = await axios.post(
        `${base}/api/auth/refresh`,
        { refreshToken: rawRefresh },
        { validateStatus: () => true }
      );
      assert.strictEqual(replayOldRefresh.status, 401, "Replaying rotated-out refresh token must fail with 401");

      await axios.post(
        `${base}/api/user/logout-all-devices`,
        {},
        { headers: { Authorization: `Bearer ${refreshRes1.data.accessToken}` } }
      );
      const postLogoutRefresh = await axios.post(
        `${base}/api/auth/refresh`,
        { refreshToken: refreshRes1.data.refreshToken },
        { validateStatus: () => true }
      );
      assert.strictEqual(postLogoutRefresh.status, 401);

      const forgotReg = await axios.post(`${base}/api/auth/forgot-password`, { email: "regular-privacy-check@example.com" });
      const forgotUnreg = await axios.post(`${base}/api/auth/forgot-password`, { email: `nonexistent-${Date.now()}@zytherion.ai` });
      assert.strictEqual(forgotReg.status, 200);
      assert.strictEqual(forgotUnreg.status, 200);
      assert.strictEqual(forgotReg.data.message, forgotUnreg.data.message);

      // Phase G: Upload MIME, SVG & magic-byte validation
      const uploadConv = await axios.post(`${base}/api/conversations`, { title: "Upload Security Check" }, auth1);
      const uploadConvId = uploadConv.data.conversation.id || uploadConv.data.conversation._id;
      const svgReject = await axios.post(
        `${base}/api/conversations/${uploadConvId}/attachments`,
        {
          filename: "xss.svg",
          mimeType: "image/svg+xml",
          contentBase64: Buffer.from("<svg onload='alert(1)'></svg>").toString("base64"),
        },
        { ...auth1, validateStatus: () => true }
      );
      assert.strictEqual(svgReject.status, 400);

      const fakePngReject = await axios.post(
        `${base}/api/conversations/${uploadConvId}/attachments`,
        {
          filename: "spoof.png",
          mimeType: "image/png",
          contentBase64: Buffer.from("<svg>not-a-png</svg>").toString("base64"),
        },
        { ...auth1, validateStatus: () => true }
      );
      assert.strictEqual(fakePngReject.status, 400);

      const badBase64Reject = await axios.post(
        `${base}/api/conversations/${uploadConvId}/attachments`,
        {
          filename: "bad.png",
          mimeType: "image/png",
          contentBase64: "data:image/png;base64,!!!not-base64!!!",
        },
        { ...auth1, validateStatus: () => true }
      );
      assert.strictEqual(badBase64Reject.status, 400);

      const binaryAsTxtReject = await axios.post(
        `${base}/api/conversations/${uploadConvId}/attachments`,
        {
          filename: "binary.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]).toString("base64"),
        },
        { ...auth1, validateStatus: () => true }
      );
      assert.strictEqual(binaryAsTxtReject.status, 400, `Expected 400 for binary-as-text upload, got ${binaryAsTxtReject.status}`);

      const validPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const validPngRes = await axios.post(
        `${base}/api/conversations/${uploadConvId}/attachments`,
        {
          filename: "pixel.png",
          mimeType: "image/png",
          contentBase64: `data:image/png;base64,${validPngBytes.toString("base64")}`,
        },
        auth1
      );
      assert.strictEqual(validPngRes.status, 201);

      // Phase H: Model catalog ?refresh=true gating for non-admin
      const nonAdminGetRefresh = await axios.get(`${base}/api/models?refresh=true`, {
        ...regAuth,
        validateStatus: () => true,
      });
      assert.strictEqual(nonAdminGetRefresh.status, 403, `Expected 403 on non-admin GET /api/models?refresh=true, got ${nonAdminGetRefresh.status}`);
      const nonAdminPostRefresh = await axios.post(
        `${base}/api/models/default?refresh=true`,
        { providerKey: "openrouter", modelId: "openai/gpt-4o-mini" },
        { ...regAuth, validateStatus: () => true }
      );
      assert.strictEqual(nonAdminPostRefresh.status, 403, `Expected 403 on non-admin POST /api/models/default?refresh=true, got ${nonAdminPostRefresh.status}`);
      const adminGetRefresh = await axios.get(`${base}/api/models?refresh=true`, auth1);
      assert.strictEqual(adminGetRefresh.status, 200);
    });

    // 20. Auto-Model Context Window Compaction & Resilience (Phase I)
    await runSuite(20, "Auto-Model Context Window Resolution & Bounded Compaction (Phase I)", async () => {
      // Test auto-model routing via HTTP chat with modelId="auto" (full deterministic tiny-window 4096 mock requires Node in-process executeAgentTurn/runtimeDb hooks)
      const autoConv = await axios.post(`${base}/api/conversations`, { title: "Auto Mode Check" }, auth2);
      const autoConvId = autoConv.data.conversation.id || autoConv.data.conversation._id;
      const autoChat = await axios.post(
        `${base}/api/chat`,
        {
          conversationId: autoConvId,
          providerKey: "openrouter",
          modelId: "auto",
          message: "Reply with 'AUTO_OK' only.",
        },
        auth2
      );
      assert.strictEqual(autoChat.status, 200);
      assert(
        false,
        "Suite 20 deterministic 4096-window auto compaction & poisoned-metadata fault-recovery assertions require Node in-process runtimeDb/executeAgentTurn/axios hooks unavailable via zytherion-server HTTP API"
      );
    });

    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    console.log(`\nSUMMARY: ${passed}/20 suites passed, ${failed}/20 failed`);
    console.log(JSON.stringify({ binary: RUST_BINARY, pid: child.pid, port, passed, failed, results }, null, 2));
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (tmpDir && tmpDir.startsWith(os.tmpdir()) && path.basename(tmpDir).startsWith("zytherion-rust-e2e-")) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error("❌ RUST E2E GATE RUNNER CRASHED:", formatErr(err));
  process.exit(1);
});
