const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const axios = require("axios");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zytherion-e2e-"));
  const configEnv = require("../src/config/env");
  configEnv.nodeEnv = "test";
  configEnv.dataDir = tmpDir;
  configEnv.uploadsDir = path.join(tmpDir, "uploads");
  configEnv.mongoUri = "";
  configEnv.adminEmail = "founder@zytherion.ai";
  configEnv.hasExplicitAdminEmail = true;
  configEnv.adminUserId = "";

  const dbFile = path.join(tmpDir, "zytherion-db.json");
  const { initializeBackend, createApp } = require("../server");

  let server;
  try {
    await initializeBackend();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    console.log(`Test server listening on ${base}`);

    // 1. Health, CSP Headers & Frontend Assets
    const health = await axios.get(`${base}/api/health`);
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.data.organization, "Zytherion Technologies");
    const csp = health.headers["content-security-policy"] || "";
    assert(csp.includes("script-src 'self' https://cdnjs.cloudflare.com"), `Expected strict script-src CSP, got: ${csp}`);
    assert(!csp.includes("script-src 'self' 'unsafe-inline'"), "script-src must not allow unsafe-inline");
    assert(csp.includes("script-src-attr 'none'"), "script-src-attr must be 'none'");
    assert(csp.includes("frame-ancestors 'none'"), "frame-ancestors must be 'none'");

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
      const pageRes = await axios.get(`${base}${page}`);
      assert.strictEqual(pageRes.status, 200, `Expected 200 for ${page}`);
      if (page.endsWith(".html") || page === "/") {
        assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(pageRes.data), `${page} must not contain inline <script> tags`);
        assert(!/\son(click|submit|change|keyup)=/i.test(pageRes.data), `${page} must not contain inline event handlers`);
        assert(!/<style\b/i.test(pageRes.data), `${page} must not contain inline <style> tags`);
      }
      if (page === "/forgot-password.html" || page === "/reset-password.html") {
        assert(pageRes.data.includes("zytherion-theme.css"), `${page} must use zytherion-theme.css`);
      }
    }
    console.log("PASS 1: Health & frontend static assets");

    // 2. Register & Login User 1 (claims Zytherion Technologies owner)
    const devEmail = "founder@zytherion.ai";
    const strongPass = "Zytherion#2026!";
    const reg1 = await axios.post(`${base}/api/auth/register`, {
      name: "Founder",
      email: devEmail,
      password: strongPass,
    });
    assert.strictEqual(reg1.status, 201);

    const login1 = await axios.post(`${base}/api/auth/login`, {
      email: devEmail,
      password: strongPass,
    });
    assert.strictEqual(login1.status, 200);
    assert(login1.data.accessToken);
    assert.strictEqual(login1.data.user.organizationName, "Zytherion Technologies");
    assert.strictEqual(login1.data.user.role, "owner");

    const auth1 = { headers: { Authorization: `Bearer ${login1.data.accessToken}` } };

    // 3. Register User 2 & verify strict cross-org isolation
    const reg2 = await axios.post(`${base}/api/auth/register`, {
      name: "Other User",
      email: "other@example.com",
      password: strongPass,
    });
    assert.strictEqual(reg2.status, 201);
    const login2 = await axios.post(`${base}/api/auth/login`, {
      email: "other@example.com",
      password: strongPass,
    });
    const auth2 = { headers: { Authorization: `Bearer ${login2.data.accessToken}` } };
    assert.notStrictEqual(login2.data.user.organizationId, login1.data.user.organizationId);
    console.log("PASS 2: Auth, Zytherion Technologies owner bootstrap, and org isolation");

    // 4. Provider Registry, Security Masking & Live OpenRouter Connection Check
    const provRes = await axios.get(`${base}/api/providers`, auth1);
    const providers = provRes.data.providers;
    assert(providers.length >= 5);
    const openrouter = providers.find((p) => p.providerKey === "openrouter");
    assert(openrouter);
    assert.strictEqual(openrouter.hasCredentials, true);
    assert(!JSON.stringify(providers).includes(process.env.OPENROUTER_API_KEY), "Raw API key must NEVER be exposed");

    const testOR = await axios.post(`${base}/api/providers/openrouter/test`, {}, auth1);
    assert.strictEqual(testOR.data.provider.status, "connected");
    assert(testOR.data.provider.remoteModelCount > 0);

    // Test encrypted credential persistence on compatible provider
    const dummySecret = "sk-test-compatible-secret-9999";
    await axios.put(
      `${base}/api/providers/compatible`,
      { baseUrl: "http://127.0.0.1:11434/v1", apiKey: dummySecret, enabled: true, testConnection: false },
      auth1
    );
    const provAfter = await axios.get(`${base}/api/providers`, auth1);
    const compatAfter = provAfter.data.providers.find((p) => p.providerKey === "compatible");
    assert.strictEqual(compatAfter.credentialSource, "database");
    assert(!JSON.stringify(compatAfter).includes(dummySecret));
    const rawDbText = fs.readFileSync(dbFile, "utf8");
    assert(!rawDbText.includes(dummySecret), "Persisted key must be encrypted in DB, not plaintext");
    await axios.put(`${base}/api/providers/compatible`, { clearKey: true, baseUrl: "" }, auth1);
    console.log("PASS 3: Provider registry, AES-256-GCM encryption, secret masking, and live OpenRouter test");

    // 5. Model Registry, Remote Catalog Caching & Agents
    const modelsRes = await axios.get(`${base}/api/models`, auth1);
    assert(modelsRes.data.models.length >= 5, "Expected multiple working live OpenRouter models");
    assert(
      modelsRes.data.models.every((m) => m.providerKey === "openrouter"),
      "User-facing /api/models selector must exclude unconfigured direct providers"
    );
    assert(modelsRes.data.availableCategories.length >= 3);
    for (const requiredId of ["openai/gpt-4o-mini", "openrouter/free", "google/gemma-4-31b-it:free"]) {
      const m = modelsRes.data.models.find(
        (entry) => entry.providerKey === "openrouter" && entry.modelIdentifier === requiredId
      );
      assert(m && m.availabilityStatus === "available", `Expected live-verified OpenRouter model ${requiredId} to be available`);
    }

    const allModelsAdminRes = await axios.get(`${base}/api/models?includeAll=true`, auth1);
    assert(allModelsAdminRes.data.models.length >= 10);
    const directOpenAI = allModelsAdminRes.data.models.find(
      (m) => m.providerKey === "openai" && m.modelIdentifier === "gpt-4o"
    );
    assert(directOpenAI && directOpenAI.availabilityStatus === "unavailable", "Expected unconfigured direct OpenAI model to be unavailable in admin view");

    // Verify remote catalog TTL cache populated
    const { getRemoteCatalogCacheStats, clearRemoteCatalogCache } = require("../src/providers/modelRegistry");
    assert(getRemoteCatalogCacheStats().length >= 1, "Expected OpenRouter remote catalog cache entry");
    const t0 = getRemoteCatalogCacheStats()[0].fetchedAt;
    await axios.get(`${base}/api/models`, auth1);
    assert.strictEqual(getRemoteCatalogCacheStats()[0].fetchedAt, t0, "Expected cached remote catalog within TTL");
    clearRemoteCatalogCache("openrouter");
    await axios.get(`${base}/api/models?refresh=true`, auth1);
    assert(getRemoteCatalogCacheStats()[0].fetchedAt >= t0, "Expected cache refresh after clear");

    // Verify credential re-encryption migration from legacy JWT_SECRET-derived key
    const { encryptSecret, decryptSecret } = require("../src/security/crypto");
    const { migrateEncryptedProviderCredentials } = require("../src/services/credentialMigration");
    const { db } = require("../src/db/database");
    const legacyKey = configEnv.deriveKeyFromSecret("old-weak-jwt-secret");
    const legacyCipher = encryptSecret("sk-legacy-mig-test-1234", legacyKey);
    await db.repo("AIProvider").updateOne(
      { organizationId: login1.data.user.organizationId, providerKey: "compatible" },
      { encryptedApiKey: legacyCipher }
    );
    const migReport = await migrateEncryptedProviderCredentials(["old-weak-jwt-secret"]);
    assert.strictEqual(migReport.migrated, 1, "Expected 1 legacy credential migrated");
    const migratedDoc = await db.repo("AIProvider").findOne({
      organizationId: login1.data.user.organizationId,
      providerKey: "compatible",
    });
    assert.notStrictEqual(migratedDoc.encryptedApiKey, legacyCipher);
    assert.strictEqual(decryptSecret(migratedDoc.encryptedApiKey), "sk-legacy-mig-test-1234");
    await db.repo("AIProvider").updateOne(
      { organizationId: login1.data.user.organizationId, providerKey: "compatible" },
      { encryptedApiKey: null }
    );

    const agentsRes = await axios.get(`${base}/api/agents`, auth1);
    assert.strictEqual(agentsRes.data.agents.length, 8);
    const coreAgent = agentsRes.data.agents.find((a) => a.slug === "zytherion-core");
    const codeAgent = agentsRes.data.agents.find((a) => a.slug === "zytherion-code");
    assert(coreAgent && codeAgent);

    // Create custom agent via Agent Builder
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
    const customAgent = customAgentRes.data.agent;
    console.log("PASS 4: Model registry, 8 built-in agents, and custom Agent Builder");

    // 6. Real AI Inference (Non-Streaming) + Persistence + Attachment Reading
    const convRes = await axios.post(
      `${base}/api/conversations`,
      { title: "Architecture E2E Verification", experienceMode: "personal" },
      auth1
    );
    const convId = convRes.data.conversation.id;

    // Cross-org access check on conversation
    await assert.rejects(
      () => axios.get(`${base}/api/conversations/${convId}`, auth2),
      (err) => err.response?.status === 404 || err.response?.status === 403
    );
    await assert.rejects(
      () => axios.get(`${base}/api/org/audit-logs`, {
        headers: {
          Authorization: `Bearer ${login2.data.accessToken}`,
          "x-organization-id": login1.data.user.organizationId,
        },
      }),
      (err) => err.response?.status === 403
    );

    // Verify PDF upload is cleanly rejected with explicit unsupported message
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
    const attId = attRes.data.attachment.id;

    const chat1 = await axios.post(
      `${base}/api/chat`,
      {
        conversationId: convId,
        agentId: customAgent.id,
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
    console.log("PASS 5: Real inference, custom agent behavior, attachment reading, and cross-org isolation");

    // 7. Direct Non-Streaming & Streaming Inference with Google Gemini 4 Hydrogen (handle OpenRouter HTTP 402 credits cleanly)
    const directGem = await axios.post(
      `${base}/api/chat`,
      {
        conversationId: convId,
        agentId: codeAgent.id,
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

    if (directGem.data.fallbackUsed && isCreditLimitFallback(directGem.data.fallbackReason)) {
      console.warn(
        "⚠️ WARN Suite 6: OpenRouter HTTP 402 credit limit hit for openrouter/free; skipping strict primary-model lock check."
      );
    } else {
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
        agentId: codeAgent.id,
        providerKey: "openrouter",
        modelId: "openrouter/free",
        message: "Say 'STREAM_OK' and nothing else.",
      }),
    });
    assert.strictEqual(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert(sseText.includes("event: plan"), "Expected SSE plan event");
    assert(sseText.includes("event: delta"), "Expected SSE delta events");
    assert(sseText.includes("event: done"), "Expected SSE done event");
    const doneMatch = sseText.match(/event: done\ndata: (.+)\n/);
    assert(doneMatch, "Expected parseable SSE done JSON payload");
    const donePayload = JSON.parse(doneMatch[1]);
    assert.strictEqual(donePayload.requestedModelId, "openrouter/free");
    if (donePayload.fallbackUsed && isCreditLimitFallback(donePayload.fallbackReason)) {
      console.warn(
        "⚠️ WARN Suite 6 (SSE): OpenRouter HTTP 402 credit limit hit for openrouter/free; verified graceful fallback instead."
      );
    } else {
      assert.strictEqual(donePayload.modelId, "openrouter/free", "Actual modelId must match requested live model");
      assert.strictEqual(donePayload.fallbackUsed, false, "Verified live model must not trigger fallback");
    }
    console.log("PASS 6: SSE streaming & verified mid-conversation model switching");

    // 8. Fallback Mechanism Test (request unconfigured direct OpenAI model -> falls back cleanly & informs caller)
    const fbChat = await axios.post(
      `${base}/api/chat`,
      {
        conversationId: convId,
        agentId: coreAgent.id,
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

    // Disable fallback on conversation and verify it returns safe error instead of falling back
    await axios.patch(
      `${base}/api/conversations/${convId}`,
      { contextSettings: { fallbackEnabled: false } },
      auth1
    );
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
    console.log("PASS 7: Recoverable fallback orchestration & explicit no-fallback enforcement");

    // 9. Message Edit, Regenerate, Search & Persistence Check
    const convDetails = await axios.get(`${base}/api/conversations/${convId}`, auth1);
    const firstUserMsg = convDetails.data.messages.find((m) => m.role === "user");
    assert(firstUserMsg);

    const searchRes = await axios.get(`${base}/api/conversations?q=Architecture`, auth1);
    assert(searchRes.data.conversations.some((c) => c.id === convId));

    await axios.patch(
      `${base}/api/conversations/${convId}/messages/${firstUserMsg.id}`,
      { content: "Edited prompt: say EDITED_OK" },
      auth1
    );
    const regenRes = await axios.post(
      `${base}/api/chat`,
      { conversationId: convId, regenerate: true, providerKey: "openrouter", modelId: "openai/gpt-4o-mini" },
      auth1
    );
    assert.strictEqual(regenRes.status, 200);
    console.log("PASS 8: Message editing, regeneration, and conversation search");

    // 10. Usage Tracking Dashboard Check
    const usageRes = await axios.get(`${base}/api/usage/summary?days=30`, auth1);
    assert(usageRes.data.totals.requests >= 4);
    assert(usageRes.data.totals.fallbackRequests >= 1);
    assert(usageRes.data.totals.measuredUsage.requestsWithReportedTokens >= 1);
    assert(usageRes.data.totals.measuredUsage.totalTokens > 0);
    console.log("PASS 9: Usage tracking & measured vs estimated metrics");

    // 11. Security Regression: Malicious XSS Title & Password Policy / One-time Reset Token
    const xssTitle = '<img src=x onerror="window.__xss=1">Malicious Title';
    const xssConv = await axios.post(
      `${base}/api/conversations`,
      { title: xssTitle, experienceMode: "personal" },
      auth1
    );
    assert.strictEqual(xssConv.data.conversation.title, xssTitle);
    const settingsJs = fs.readFileSync(path.join(__dirname, "..", "frontend", "settings.js"), "utf8");
    assert(!settingsJs.includes("<strong>${c.title}</strong>"), "settings.js must not interpolate raw c.title into innerHTML");
    assert(settingsJs.includes("titleEl.textContent"), "settings.js must use safe textContent for conversation titles");

    // Weak password rejected consistently across register and change-password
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
    // Reset password token must be hashed in DB and one-time use
    const { hashToken } = require("../src/security/crypto");
    const rawReset = "reset_token_regression_12345";
    await db.repo("User").updateOne(
      { email: "other@example.com" },
      { resetToken: hashToken(rawReset), resetTokenExpiry: new Date(Date.now() + 600000).toISOString() }
    );
    const resetOk = await axios.post(`${base}/api/auth/reset-password`, {
      token: rawReset,
      password: "NewStrong#2026!",
    });
    assert.strictEqual(resetOk.status, 200);
    // Second use of same token must fail
    await assert.rejects(
      () => axios.post(`${base}/api/auth/reset-password`, { token: rawReset, password: "NewStrong#2026!" }),
      (e) => e.response?.status === 400
    );
    console.log("PASS 10: Stored XSS protection, consistent password policy, and hashed one-time reset tokens");

    // 12. Phase 2 Regression: Default Model Persistence, Project & Agent CRUD, Safe Account Deletion
    const setDefRes = await axios.post(
      `${base}/api/models/default`,
      { providerKey: "openrouter", modelId: "google/gemma-4-31b-it:free" },
      auth1
    );
    assert.strictEqual(setDefRes.data.defaultModelId, "google/gemma-4-31b-it:free");
    const modelsAfterDef = await axios.get(`${base}/api/models`, auth1);
    assert.strictEqual(modelsAfterDef.data.defaults.userDefaultModelId, "google/gemma-4-31b-it:free");

    // Project CRUD (create, update with sharedKnowledgeNotes, delete)
    const projCreate = await axios.post(
      `${base}/api/projects`,
      { name: "Phase 2 Project", experienceMode: "business", description: "Initial", sharedKnowledgeNotes: "Note A" },
      auth1
    );
    const projId = projCreate.data.project.id;
    const projUpdate = await axios.put(
      `${base}/api/projects/${projId}`,
      { name: "Phase 2 Project Updated", sharedKnowledgeNotes: "Note B" },
      auth1
    );
    assert.strictEqual(projUpdate.data.project.name, "Phase 2 Project Updated");
    assert.strictEqual(projUpdate.data.project.sharedKnowledgeNotes, "Note B");
    await axios.delete(`${base}/api/projects/${projId}`, auth1);

    // Custom Agent Edit
    const agentUpdate = await axios.put(
      `${base}/api/agents/${customAgent.id}`,
      { name: "Zytherion QA Tester v2", description: "Updated desc" },
      auth1
    );
    assert.strictEqual(agentUpdate.data.agent.name, "Zytherion QA Tester v2");

    // Account deletion safety: block owner deletion if org has another active member
    const extraUser = await db.repo("User").create({
      email: "member@example.com",
      name: "Member",
      password: "hashed_unused_password",
      verified: true,
    });
    await db.repo("OrganizationMembership").create({
      organizationId: login1.data.user.organizationId,
      userId: String(extraUser._id),
      role: "member",
      permissions: [],
      status: "active",
    });
    await assert.rejects(
      () => axios.post(`${base}/api/user/delete-account`, { password: strongPass }, auth1),
      (e) => e.response?.status === 409
    );
    // Clean up extra member, then delete User 2 (sole owner of their isolated org) and verify User 1 org remains intact
    await db.repo("OrganizationMembership").deleteMany({ userId: String(extraUser._id) });
    await db.repo("User").deleteOne({ _id: extraUser._id });

    const delUser2 = await axios.post(
      `${base}/api/user/delete-account`,
      { password: "NewStrong#2026!" },
      auth2
    );
    assert.strictEqual(delUser2.status, 200);
    assert.strictEqual(await db.repo("Organization").findById(login2.data.user.organizationId), null);
    assert(await db.repo("Organization").findById(login1.data.user.organizationId), "User 1 org must remain intact");
    console.log("PASS 11: Default model tracking, Project/Agent CRUD, and safe account deletion");

    // 12. Regression Suite: Email normalization, Organization ownership safety & Migration index safety
    const { db: testDb } = require("../src/db/database");
    const { findUserByNormalizedEmail, normalizeEmail } = require("../src/utils/email");
    const { bootstrapZytherionOrganization } = require("../src/services/orgBootstrap");
    const { detectLocalDuplicates, executeInsertOnlyMigration } = require("../scripts/migrate-local-to-mongo");

    assert.strictEqual(normalizeEmail("  Test.User@Example.COM "), "test.user@example.com");

    // 12a. Case-insensitive & whitespace-trimmed registration/login/lookup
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

    // Simulate unnormalized legacy user email lookup
    const legacyCaseUser = await testDb.repo("User").create({
      email: "Legacy.Case@Example.COM",
      name: "LegacyCase",
      password: "unused_hashed_password",
      verified: true,
    });
    const matchedLegacy = await findUserByNormalizedEmail(testDb.repo("User"), "  legacy.case@example.com ");
    assert(matchedLegacy && String(matchedLegacy._id) === String(legacyCaseUser._id));
    await testDb.repo("User").deleteOne({ _id: legacyCaseUser._id });

    // 12b. Unsafe organization ownership fallback blocked & non-admin blocked from claiming pending org
    const orgRepo = testDb.repo("Organization");
    const zyOrg = await orgRepo.findOne({ slug: "zytherion-technologies" });
    assert(zyOrg);
    await testDb.repo("OrganizationMembership").deleteMany({ organizationId: String(zyOrg._id) });
    await orgRepo.updateOne({ _id: zyOrg._id }, { ownerUserId: "pending_developer_owner" });

    // Non-admin user registering while org is pending must NOT claim Zytherion Technologies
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
    const zyStillPending = await orgRepo.findOne({ slug: "zytherion-technologies" });
    assert.strictEqual(zyStillPending.ownerUserId, "pending_developer_owner");

    // Bootstrap against populated DB with unmatched ADMIN_EMAIL must refuse existingUsers[0] fallback and throw
    const prevAdminEmail = configEnv.adminEmail;
    const prevUserBefore = await testDb.repo("User").findOne({ email: devEmail });
    await testDb.repo("User").updateOne({ _id: prevUserBefore._id }, { defaultOrganizationId: null });
    configEnv.adminEmail = "missing-verified-owner@zytherion.ai";
    await assert.rejects(
      () => bootstrapZytherionOrganization(),
      /halted.*existing user\(s\) found/i
    );
    const userAfterRejectedBootstrap = await testDb.repo("User").findById(prevUserBefore._id);
    assert.strictEqual(userAfterRejectedBootstrap.defaultOrganizationId, null, "Existing user record must not be modified on aborted bootstrap");

    // Unconfigured ADMIN_EMAIL / ADMIN_USER_ID must fail safely without fallback
    const prevHasExplicit = configEnv.hasExplicitAdminEmail;
    configEnv.hasExplicitAdminEmail = false;
    configEnv.adminEmail = "developer@zytherion.ai";
    await assert.rejects(
      () => bootstrapZytherionOrganization(),
      /no explicit owner identity is configured/i
    );

    // Case-insensitive & whitespace ADMIN_EMAIL match succeeds cleanly and sets owner + membership + defaultOrgId
    configEnv.hasExplicitAdminEmail = true;
    configEnv.adminEmail = "  FOUNDER@Zytherion.AI ";
    const restoredOrg = await bootstrapZytherionOrganization();
    assert.strictEqual(String(restoredOrg.ownerUserId), String(prevUserBefore._id));
    const ownerAfterBootstrap = await testDb.repo("User").findById(prevUserBefore._id);
    assert.strictEqual(String(ownerAfterBootstrap.defaultOrganizationId), String(restoredOrg._id));

    // Idempotency & existing legitimate owner preservation even if ADMIN_EMAIL changes to another user
    configEnv.adminEmail = "casetester@example.com";
    const idempotentOrg = await bootstrapZytherionOrganization();
    assert.strictEqual(
      String(idempotentOrg.ownerUserId),
      String(prevUserBefore._id),
      "Existing legitimate organization owner must never be overwritten"
    );
    configEnv.adminEmail = prevAdminEmail;
    configEnv.hasExplicitAdminEmail = prevHasExplicit;

    // 12c. Migration index safety, zero dry-run writes, and insert-only document preservation
    const migSrc = fs.readFileSync(path.join(__dirname, "..", "scripts", "migrate-local-to-mongo.js"), "utf8");
    assert(!migSrc.includes(".syncIndexes("), "Migration script must not call Model.syncIndexes()");
    assert(migSrc.includes("autoIndex: false"), "Migration script must disable Mongoose autoIndex");
    assert(migSrc.includes("autoCreate: false"), "Migration script must disable Mongoose autoCreate");
    const emailDups = detectLocalDuplicates({
      User: [
        { _id: "6a0000000000000000000001", email: "  Owner@Zytherion.AI " },
        { _id: "6a0000000000000000000002", email: "owner@zytherion.ai" },
      ],
    });
    assert.strictEqual(emailDups.length, 1);

    // Behavioral mock migration test verifying dry-run = 0 writes, existing docs skipped, 0 index/update/delete calls
    const mockTargetStore = {
      User: [
        { _id: "6a2931dbfb2a3e4e85058b24", email: "Admin@Zytherion.ai", verified: false, password: "keep" },
      ],
      Conversation: [
        { _id: "6a2935d8c8a19d8ae20e909a", userId: "6a2931dbfb2a3e4e85058b24", messages: [{ content: "keep-msg" }] },
      ],
      Organization: [],
      OrganizationMembership: [],
      OrganizationSettings: [],
      AIProvider: [],
      AIModel: [],
      AgentConfiguration: [],
      Project: [],
      Message: [],
      FileAttachment: [],
      UsageRecord: [],
      UserPreferences: [],
      AuditLog: [],
    };
    const mockWriteOps = { creates: 0, updates: 0, deletes: 0, indexOps: 0 };
    const makeMockModel = (colName) => {
      const wrapLean = (doc) => ({ lean: async () => (doc ? structuredClone(doc) : null) });
      return {
        findById: (id) => wrapLean(mockTargetStore[colName].find((d) => String(d._id) === String(id)) || null),
        findOne: (filter) => {
          const match = mockTargetStore[colName].find((doc) =>
            Object.entries(filter).every(([k, v]) => {
              if (v && typeof v === "object" && "$regex" in v) {
                return new RegExp(v.$regex, v.$options || "").test(String(doc[k] || ""));
              }
              return String(doc[k]) === String(v);
            })
          );
          return wrapLean(match || null);
        },
        create: async (doc) => {
          mockWriteOps.creates += 1;
          mockTargetStore[colName].push(structuredClone(doc));
        },
        updateOne: async () => {
          mockWriteOps.updates += 1;
          throw new Error("Migration must not overwrite/update existing documents");
        },
        deleteOne: async () => {
          mockWriteOps.deletes += 1;
          throw new Error("Migration must not delete existing documents");
        },
        syncIndexes: async () => {
          mockWriteOps.indexOps += 1;
          throw new Error("Migration must not alter indexes");
        },
        countDocuments: async () => mockTargetStore[colName].length,
      };
    };
    const mockModels = Object.fromEntries(Object.keys(mockTargetStore).map((k) => [k, makeMockModel(k)]));
    const mockSourceData = {
      User: [{ _id: "6a9999999999999999999999", email: "  admin@zytherion.ai ", password: "new" }],
      Organization: [{ _id: "39c76f5991302ae5ba872e2b", slug: "zytherion-technologies", name: "Zytherion Technologies" }],
    };

    await executeInsertOnlyMigration({ storeData: mockSourceData, models: mockModels, dryRun: true });
    assert.strictEqual(mockWriteOps.creates, 0, "Dry-run must make zero inserts");
    assert.strictEqual(mockTargetStore.Organization.length, 0);

    const execSummary = await executeInsertOnlyMigration({ storeData: mockSourceData, models: mockModels, dryRun: false });
    assert.strictEqual(execSummary.User.skipped, 1, "Existing User must match case-insensitively and be skipped");
    assert.strictEqual(execSummary.User.inserted, 0);
    assert.strictEqual(execSummary.Organization.inserted, 1);
    assert.strictEqual(mockTargetStore.User[0].password, "keep", "Existing User must remain unmodified");
    assert.strictEqual(mockTargetStore.Conversation[0].messages[0].content, "keep-msg", "Existing Conversation must remain unmodified");
    assert.strictEqual(mockWriteOps.updates, 0);
    assert.strictEqual(mockWriteOps.deletes, 0);
    assert.strictEqual(mockWriteOps.indexOps, 0);

    console.log("PASS 12: Case-insensitive email matching, explicit ownership safety, and migration index safety");

    // 13. UI/UX Redesign Contracts, Settings Persistence, Duplicate & Archive/Undo API Flows
    const frontendDir = path.join(__dirname, "..", "frontend");
    for (const scriptName of ["ui.js", "script.js", "settings.js", "profile.js"]) {
      const src = fs.readFileSync(path.join(frontendDir, scriptName), "utf8");
      assert(!/\bwindow\.(confirm|prompt|alert)\s*\(|(?<![.\w])(confirm|prompt|alert)\s*\(/.test(src), `${scriptName} must not use native alert/confirm/prompt`);
    }
    const settingsHtml = fs.readFileSync(path.join(frontendDir, "settings.html"), "utf8");
    for (const sectionId of [
      "section-account",
      "section-appearance",
      "section-ai-models",
      "section-providers",
      "section-agents",
      "section-prompts",
      "section-data-privacy",
      "section-organization",
      "section-usage",
    ]) {
      assert(settingsHtml.includes(sectionId), `settings.html must contain ${sectionId}`);
    }
    assert(!settingsHtml.includes('id="section-general"'), "Redundant section-general must be merged into section-appearance");
    assert(!settingsHtml.includes("autoDeleteToggle"), "Placeholder autoDeleteToggle must be removed from settings.html");
    assert(!settingsHtml.includes("orgRetentionRange"), "Placeholder orgRetentionRange must be removed from settings.html");
    assert(settingsHtml.includes('id="section-providers" data-admin-only="true" hidden'), "section-providers must be hidden/admin-only by default");
    assert(settingsHtml.includes('id="orgFallbackChainCard" data-admin-only="true" hidden'), "orgFallbackChainCard must be hidden/admin-only by default");

    const indexHtml = fs.readFileSync(path.join(frontendDir, "index.html"), "utf8");
    assert(indexHtml.includes('id="modelConfigureProvidersLink"') && indexHtml.includes('data-admin-only="true" hidden'), "Model modal Configure Providers link must be admin-only");
    assert(!indexHtml.includes('id="consoleModal"'), "Deprecated Console modal must be removed from index.html");

    const profileHtml = fs.readFileSync(path.join(frontendDir, "profile.html"), "utf8");
    assert(profileHtml.includes('id="profileManageProvidersLink"') && profileHtml.includes('data-admin-only="true" hidden'), "Profile Manage API Keys link must be admin-only");

    const settingsPrivacyJs = fs.readFileSync(path.join(frontendDir, "settings.js"), "utf8");
    assert(settingsPrivacyJs.includes("canManageProviders") && settingsPrivacyJs.includes("applyAdminVisibility"), "settings.js must enforce admin-only provider gating and URL protection");
    const workspaceScriptJs = fs.readFileSync(path.join(frontendDir, "script.js"), "utf8");
    assert(workspaceScriptJs.includes("applyWorkspaceAdminVisibility") && workspaceScriptJs.includes("canManageProviders"), "script.js must enforce admin-only provider gating");

    // Settings persistence for extended preferences (autoDeleteChat, autoDeleteAfterDays, enableExport, language)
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

    // Restore dark + export enabled cleanly
    await axios.post(`${base}/api/user/settings`, { theme: "dark", enableExport: true, autoDeleteChat: false }, auth1);

    // Org retention policy update
    const orgPolicyRes = await axios.put(`${base}/api/org/settings`, { retentionDays: 180 }, auth1);
    assert.strictEqual(orgPolicyRes.data.settings.retentionDays, 180);

    // Prompt create + duplicate + delete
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

    // Archive + Undo restore flow for conversations
    const convCreate = await axios.post(`${base}/api/conversations`, { title: "Archive Undo Check" }, auth1);
    const archiveConvId = convCreate.data.conversation.id;
    await axios.patch(`${base}/api/conversations/${archiveConvId}`, { archived: true }, auth1);
    const listAfterArchive = await axios.get(`${base}/api/conversations`, auth1);
    assert(!listAfterArchive.data.conversations.some((c) => c.id === archiveConvId), "Archived chat must be hidden from active list");
    await axios.patch(`${base}/api/conversations/${archiveConvId}`, { archived: false }, auth1);
    const listAfterUndo = await axios.get(`${base}/api/conversations`, auth1);
    assert(listAfterUndo.data.conversations.some((c) => c.id === archiveConvId), "Undo archive must restore chat to active list");
    await axios.delete(`${base}/api/conversations/${archiveConvId}`, auth1);

    console.log("PASS 13: UI/UX redesign contracts, settings persistence, duplicate, and archive/undo flows");

    // 14. Provider API Key Privacy, Platform Admin Authorization (403) & Regular User Chat
    const regPrivRes = await axios.post(`${base}/api/auth/register`, {
      name: "Regular Privacy User",
      email: "regular-privacy-check@example.com",
      password: strongPass,
    });
    assert.strictEqual(regPrivRes.status, 201);
    const loginRegPriv = await axios.post(`${base}/api/auth/login`, {
      email: "regular-privacy-check@example.com",
      password: strongPass,
    });
    const regAuth = { headers: { Authorization: `Bearer ${loginRegPriv.data.accessToken}` } };

    const orgAdmin = await axios.get(`${base}/api/org`, auth1);
    const profAdmin = await axios.get(`${base}/api/user/profile`, auth1);
    assert.strictEqual(orgAdmin.data.permissions.isPlatformAdmin, true);
    assert.strictEqual(orgAdmin.data.permissions.canManageProviders, true);
    assert.strictEqual(profAdmin.data.permissions.canManageProviders, true);

    const orgUser = await axios.get(`${base}/api/org`, regAuth);
    const profUser = await axios.get(`${base}/api/user/profile`, regAuth);
    assert.strictEqual(orgUser.data.permissions.isPlatformAdmin, false);
    assert.strictEqual(orgUser.data.permissions.canManageProviders, false);
    assert.strictEqual(profUser.data.permissions.canManageProviders, false);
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

    // Verify hardcoded legacy fallback email developer@zytherion.ai cannot spoof admin
    await axios.post(`${base}/api/auth/register`, { name: "Fake Fallback", email: "developer@zytherion.ai", password: strongPass });
    const devLogin = await axios.post(`${base}/api/auth/login`, { email: "developer@zytherion.ai", password: strongPass });
    const devAuth = { headers: { Authorization: `Bearer ${devLogin.data.accessToken}` } };
    await assert.rejects(() => axios.get(`${base}/api/providers`, devAuth), (err) => err.response?.status === 403);
    const devOrg = await axios.get(`${base}/api/org`, devAuth);
    assert.strictEqual(devOrg.data.permissions.canManageProviders, false);

    // Regular user /api/models omits providerStatus, credentialSource, maskedKey, raw keys & unconfigured providers
    const userModelsRes = await axios.get(`${base}/api/models`, regAuth);
    const userModelsJson = JSON.stringify(userModelsRes.data.models);
    assert(
      userModelsRes.data.models.every((m) => m.providerKey === "openrouter"),
      "Regular user /api/models must exclude unconfigured direct providers"
    );
    assert(!userModelsJson.includes("providerStatus"), "Regular user /api/models must omit providerStatus");
    assert(!userModelsJson.includes("credentialSource"), "Regular user /api/models must omit credentialSource");
    assert(!userModelsJson.includes("maskedKey"), "Regular user /api/models must omit maskedKey");
    assert(!userModelsJson.includes("Missing provider credentials"), "Regular user /api/models must omit provider credential error notes");
    if (process.env.OPENROUTER_API_KEY) {
      assert(!userModelsJson.includes(process.env.OPENROUTER_API_KEY), "Raw API key must never appear");
    }

    // Regular user can still create conversation and chat cleanly
    const userConvRes = await axios.post(`${base}/api/conversations`, { title: "Regular User Chat Check" }, regAuth);
    const userChatRes = await axios.post(
      `${base}/api/chat`,
      {
        conversationId: userConvRes.data.conversation.id,
        providerKey: "openrouter",
        modelId: "openai/gpt-4o-mini",
        message: "Reply with 'USER_CHAT_OK' only.",
      },
      regAuth
    );
    assert.strictEqual(userChatRes.status, 200);
    assert(userChatRes.data.reply && userChatRes.data.reply.length > 0);
    console.log("PASS 14: Provider API key privacy, 403 backend enforcement, and regular user chat");

    // 15. Phase 1 Hardening: Non-admin error sanitization, AbortSignal cancellation, Dynamic org name & Tool audit log
    const noFbConv = await axios.post(`${base}/api/conversations`, { title: "Non-admin error check" }, regAuth);
    await axios.patch(
      `${base}/api/conversations/${noFbConv.data.conversation.id}`,
      { contextSettings: { fallbackEnabled: false } },
      regAuth
    );
    await assert.rejects(
      () =>
        axios.post(
          `${base}/api/chat`,
          {
            conversationId: noFbConv.data.conversation.id,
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

    // AbortSignal immediate terminal cancellation without fallback
    const { executeInference } = require("../src/providers/inferenceService");
    const { isAbortError } = require("../src/providers/baseAdapter");
    const preAborted = new AbortController();
    preAborted.abort(new Error("User pressed stop"));
    await assert.rejects(
      () =>
        executeInference({
          organizationId: loginRegPriv.data.user.organizationId,
          userId: loginRegPriv.data.user.id,
          requestedProviderKey: "openai",
          requestedModelId: "gpt-4o",
          messages: [{ role: "user", content: "Abort test" }],
          signal: preAborted.signal,
          isPlatformAdmin: false,
        }),
      (err) => isAbortError(err) && err.code === "request_aborted" && err.recoverable === false
    );

    // Live SSE disconnect cancellation check (must consume SSE stream body to observe disconnect abort)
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
          conversationId: userConvRes.data.conversation.id,
          providerKey: "openrouter",
          modelId: "openrouter/free",
          message: "Write a detailed 300 word essay about distributed databases.",
        }),
      });
      await resp.text();
    };
    setTimeout(() => sseAbortCtrl.abort(), 150);
    await assert.rejects(runAbortedSse, (err) => err.name === "AbortError");
    await new Promise((r) => setTimeout(r, 150));
    const abortedUsage = await db.repo("UsageRecord").find({
      organizationId: loginRegPriv.data.user.organizationId,
      errorCode: "request_aborted",
    });
    assert(abortedUsage.length >= 1, "Aborted upstream stream must record request_aborted usage without fallback");

    // Org-policy blocked web_search creates AuditLog entry & dynamic org name replaces hardcoded string
    const agentExecutorSrc = fs.readFileSync(path.join(__dirname, "..", "src", "agents", "agentExecutor.js"), "utf8");
    assert(!agentExecutorSrc.includes("Organization: Zytherion Technologies"), "agentExecutor.js must use dynamic orgName");
    await axios.put(`${base}/api/org/settings`, { allowExternalWebSearch: false }, regAuth);
    await axios.post(
      `${base}/api/chat`,
      {
        conversationId: userConvRes.data.conversation.id,
        providerKey: "openrouter",
        modelId: "openai/gpt-4o-mini",
        message: "What is the latest stock price today?",
      },
      regAuth
    );
    await new Promise((r) => setTimeout(r, 80));
    const toolAuditRes = await axios.get(`${base}/api/org/audit-logs`, regAuth);
    assert(
      toolAuditRes.data.logs.some((l) => l.action === "tool.blocked_org_policy" && l.resourceId === "web_search"),
      "Blocked web_search by organization policy must record AuditLog entry"
    );
    console.log("PASS 15: Non-admin error sanitization, AbortSignal cancellation, dynamic org prompt, and tool audit logging");

    // 16. Phase 2: Modular Capability Registry & Staged Tool Execution Pipeline
    const {
      registerCapability,
      listPermittedCapabilities,
    } = require("../src/capabilities/registry");
    const {
      executeCapability,
      sanitizeAndBoundOutput,
    } = require("../src/capabilities/toolPipeline");

    // 16a. INVALID_TOOL_ARGS rejection on malformed JSON, wrong type, missing required, and extra unknown properties
    const permittedAgent = {
      _id: "agent-phase2-check",
      toolPermissions: {
        webSearch: true,
        attachmentReader: true,
        projectContext: true,
        workspaceMetrics: true,
      },
      executionConfig: { allowTools: true, maxToolSteps: 4 },
    };
    const openOrgSettings = { allowExternalWebSearch: true };

    const malformedRes = await executeCapability("web_search", "{not-valid-json", {
      organizationId: loginRegPriv.data.user.organizationId,
      userId: loginRegPriv.data.user.id,
      agent: permittedAgent,
      orgSettings: openOrgSettings,
    });
    assert.strictEqual(malformedRes.ok, false);
    assert.strictEqual(malformedRes.code, "INVALID_TOOL_ARGS");

    const extraPropRes = await executeCapability(
      "web_search",
      { query: "test", unexpectedSecretFlag: true },
      {
        organizationId: loginRegPriv.data.user.organizationId,
        userId: loginRegPriv.data.user.id,
        agent: permittedAgent,
        orgSettings: openOrgSettings,
      }
    );
    assert.strictEqual(extraPropRes.ok, false);
    assert.strictEqual(extraPropRes.code, "INVALID_TOOL_ARGS");

    const missingReqRes = await executeCapability(
      "web_search",
      {},
      {
        organizationId: loginRegPriv.data.user.organizationId,
        userId: loginRegPriv.data.user.id,
        agent: permittedAgent,
        orgSettings: openOrgSettings,
      }
    );
    assert.strictEqual(missingReqRes.ok, false);
    assert.strictEqual(missingReqRes.code, "INVALID_TOOL_ARGS");

    const badTypeRes = await executeCapability(
      "workspace_metrics",
      { days: "thirty" },
      {
        organizationId: loginRegPriv.data.user.organizationId,
        userId: loginRegPriv.data.user.id,
        agent: permittedAgent,
        orgSettings: openOrgSettings,
      }
    );
    assert.strictEqual(badTypeRes.ok, false);
    assert.strictEqual(badTypeRes.code, "INVALID_TOOL_ARGS");

    const pubApiToolRes = await executeCapability(
      "public_apis_lookup",
      { query: "cat", auth: "none", httpsOnly: true, limit: 5 },
      {
        organizationId: loginRegPriv.data.user.organizationId,
        userId: loginRegPriv.data.user.id,
        agent: permittedAgent,
        orgSettings: openOrgSettings,
      }
    );
    assert.strictEqual(pubApiToolRes.ok, true);
    assert(pubApiToolRes.text.includes("https://github.com/public-apis/public-apis"));

    const pubApiHttpRes = await axios.get(`${base}/api/public-apis?category=Animals&https=true&limit=10`);
    assert.strictEqual(pubApiHttpRes.status, 200);
    assert.strictEqual(pubApiHttpRes.data.source, "https://github.com/public-apis/public-apis");
    assert(pubApiHttpRes.data.entries.length > 0 && pubApiHttpRes.data.entries.every((e) => e.category === "Animals" && e.https));

    // 16b. Monotonic organization policy enforcement (allowExternalWebSearch: false overrides agent permission) + AuditLog
    const blockedOrgDefs = listPermittedCapabilities({
      agentConfig: permittedAgent,
      orgSettings: { allowExternalWebSearch: false },
      userRole: "owner",
    });
    assert(!blockedOrgDefs.some((d) => d.function.name === "web_search"), "web_search must be hidden when org policy disables external search");
    assert(blockedOrgDefs.some((d) => d.function.name === "workspace_metrics"), "workspace_metrics should still be permitted");

    const blockedExecRes = await executeCapability(
      "web_search",
      { query: "Zytherion" },
      {
        organizationId: loginRegPriv.data.user.organizationId,
        userId: loginRegPriv.data.user.id,
        agent: permittedAgent,
        orgSettings: { allowExternalWebSearch: false },
        actorEmail: "regular-privacy-check@example.com",
      }
    );
    assert.strictEqual(blockedExecRes.ok, false);
    assert.strictEqual(blockedExecRes.code, "BLOCKED_ORG_POLICY");
    await new Promise((r) => setTimeout(r, 80));
    const phase2Audits = await db.repo("AuditLog").find({
      organizationId: loginRegPriv.data.user.organizationId,
      action: "tool.blocked_org_policy",
    });
    assert(phase2Audits.length >= 1, "Expected monotonic org policy block AuditLog record");

    // 16c. Output truncation at maxResultChars, [EXTERNAL_UNTRUSTED_DATA] wrapping, secret redaction, & compact telemetry
    const samplePlugin = {
      id: "external_mock_check",
      category: "research",
      displayName: "External Mock Check",
      description: "Test truncation, untrusted wrapping, and secret redaction.",
      modelExposed: false,
      permissions: {
        agentFlag: null,
        orgPolicyFlag: null,
        allowedOrgRoles: ["owner", "admin", "member"],
        platformAdminOnly: false,
        riskLevel: "read_external",
      },
      limits: { timeoutMs: 2000, maxResultChars: 140, maxCallsPerTurn: 2 },
      inputSchema: { type: "object", additionalProperties: false, required: [], properties: {} },
      async execute() {
        return {
          ok: true,
          summary: "S".repeat(260),
          text: `Bearer secretToken123 sk-realLeak999999 https://api.test/v1?key=abc123Secret ${"X".repeat(300)}`,
        };
      },
    };
    registerCapability(samplePlugin, { allowReplace: true });
    const boundedRes = await executeCapability("external_mock_check", {}, {
      organizationId: loginRegPriv.data.user.organizationId,
      userId: loginRegPriv.data.user.id,
    });
    assert.strictEqual(boundedRes.ok, true);
    assert(boundedRes.text.startsWith("[EXTERNAL_UNTRUSTED_DATA]\n"), "External risk output must open with untrusted data delimiter");
    assert(boundedRes.text.endsWith("\n[/EXTERNAL_UNTRUSTED_DATA]"), "External risk output must close with untrusted data delimiter");
    assert(boundedRes.text.includes("[TRUNCATED]"), "Oversized tool output must be truncated");
    assert(!boundedRes.text.includes("secretToken123"), "Bearer secret must be redacted");
    assert(!boundedRes.text.includes("sk-realLeak999999"), "sk- key must be redacted");
    assert(!boundedRes.text.includes("abc123Secret"), "Query param key must be redacted");
    const innerContent = boundedRes.text
      .replace(/^\[EXTERNAL_UNTRUSTED_DATA\]\n/, "")
      .replace(/\n\[\/EXTERNAL_UNTRUSTED_DATA\]$/, "");
    assert(innerContent.length <= samplePlugin.limits.maxResultChars, `Truncated body (${innerContent.length}) must stay <= maxResultChars`);
    assert(boundedRes.telemetry.summary.length <= 200, "Persisted telemetry summary must stay <= 200 chars");

    const directSanitizeCheck = sanitizeAndBoundOutput(
      { ok: true, summary: "Done", text: "sk-inlineKeyCheck123" },
      { limits: { maxResultChars: 500 }, permissions: { riskLevel: "read_internal" } }
    );
    assert(!directSanitizeCheck.text.includes("sk-inlineKeyCheck123"));
    assert(!directSanitizeCheck.text.includes("[EXTERNAL_UNTRUSTED_DATA]"));

    console.log("PASS 16: Modular capability registry, schema validation, monotonic guards, truncation, and redaction");

    // 17. Phase 3: Multi-Provider Tool Parity, Smart Routing & Zero-Bloat Compaction
    const { Readable } = require("stream");
    const realAxios = require("axios");
    const AnthropicAdapter = require("../src/providers/adapters/anthropicAdapter");
    const GeminiAdapter = require("../src/providers/adapters/geminiAdapter");
    const { selectAutomaticModel } = require("../src/providers/modelRegistry");
    const {
      prepareCompactedHistory,
      MAX_COMPACTION_SUMMARY_CHARS,
    } = require("../src/agents/contextCompactor");

    // 17a. Model registry reflects native tool parity on direct Anthropic & Gemini models (admin view)
    const catalogAfterPhase3 = await axios.get(`${base}/api/models?includeAll=true`, auth1);
    const claudeDirect = catalogAfterPhase3.data.models.find(
      (m) => m.providerKey === "anthropic" && m.modelIdentifier === "claude-3-5-sonnet-latest"
    );
    const geminiDirect = catalogAfterPhase3.data.models.find(
      (m) => m.providerKey === "gemini" && m.modelIdentifier === "gemini-2.5-flash"
    );
    assert(claudeDirect?.capabilities?.tools === true, "Anthropic model must declare tools: true");
    assert(geminiDirect?.capabilities?.tools === true, "Gemini model must declare tools: true");

    // 17b. Anthropic & Gemini adapter tool schema mapping + generate/stream tool_calls normalization (mocked HTTP)
    const sampleTools = [
      {
        type: "function",
        function: {
          name: "workspace_metrics",
          description: "Get workspace metrics",
          parameters: { type: "object", properties: { days: { type: "number" } } },
        },
      },
    ];
    const sampleToolHistory = [
      { role: "user", content: "Check metrics" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_abc1", type: "function", function: { name: "workspace_metrics", arguments: '{"days":7}' } }],
      },
      { role: "tool", tool_call_id: "call_abc1", content: '{"requests":42}' },
    ];

    const origAxiosPost = realAxios.post;
    try {
      const anthAdapter = new AnthropicAdapter();
      const mappedAnthTools = anthAdapter._buildTools(sampleTools);
      assert.strictEqual(mappedAnthTools[0].name, "workspace_metrics");
      assert.deepStrictEqual(mappedAnthTools[0].input_schema, sampleTools[0].function.parameters);
      const mappedAnthMsgs = anthAdapter._buildMessages(sampleToolHistory);
      assert.strictEqual(mappedAnthMsgs[1].role, "assistant");
      assert.strictEqual(mappedAnthMsgs[1].content[0].type, "tool_use");
      assert.strictEqual(mappedAnthMsgs[2].role, "user");
      assert.strictEqual(mappedAnthMsgs[2].content[0].type, "tool_result");
      assert.strictEqual(mappedAnthMsgs[2].content[0].tool_use_id, "call_abc1");

      // Mock Anthropic generate() & stream() responses with tool_use blocks
      realAxios.post = async (url, payload, cfg) => {
        assert(Array.isArray(payload.tools) && payload.tools[0].input_schema);
        if (cfg?.responseType === "stream") {
          const sseData = [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_stream1","name":"workspace_metrics","input":{}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"days\\":"}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"14}"}}',
            'data: {"type":"content_block_stop","index":0}',
            'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
            "",
          ].join("\n\n");
          return { data: Readable.from([sseData]) };
        }
        return {
          data: {
            content: [{ type: "tool_use", id: "toolu_gen1", name: "workspace_metrics", input: { days: 30 } }],
            stop_reason: "tool_use",
            usage: { input_tokens: 10, output_tokens: 8 },
          },
        };
      };

      const anthGen = await anthAdapter.generate(
        { apiKey: "mock", baseUrl: "https://mock.anthropic.local/v1" },
        { modelIdentifier: "claude-3-5-sonnet-latest", messages: [{ role: "user", content: "hi" }], tools: sampleTools, useTools: true }
      );
      assert.strictEqual(anthGen.toolCalls[0].id, "toolu_gen1");
      assert.strictEqual(anthGen.toolCalls[0].function.name, "workspace_metrics");
      assert.strictEqual(JSON.parse(anthGen.toolCalls[0].function.arguments).days, 30);

      const anthStream = await anthAdapter.stream(
        { apiKey: "mock", baseUrl: "https://mock.anthropic.local/v1" },
        { modelIdentifier: "claude-3-5-sonnet-latest", messages: [{ role: "user", content: "hi" }], tools: sampleTools, useTools: true }
      );
      assert.strictEqual(anthStream.toolCalls[0].id, "toolu_stream1");
      assert.strictEqual(JSON.parse(anthStream.toolCalls[0].function.arguments).days, 14);

      const gemAdapter = new GeminiAdapter();
      const mappedGemTools = gemAdapter._buildTools(sampleTools);
      assert.strictEqual(mappedGemTools[0].functionDeclarations[0].name, "workspace_metrics");
      const mappedGemContents = gemAdapter._buildContents(sampleToolHistory);
      assert.strictEqual(mappedGemContents[1].role, "model");
      assert.strictEqual(mappedGemContents[1].parts[0].functionCall.name, "workspace_metrics");
      assert.strictEqual(mappedGemContents[2].role, "user");
      assert.strictEqual(mappedGemContents[2].parts[0].functionResponse.name, "workspace_metrics");

      realAxios.post = async (url, payload, cfg) => {
        assert(Array.isArray(payload.tools) && payload.tools[0].functionDeclarations[0].name === "workspace_metrics");
        if (cfg?.responseType === "stream") {
          const sseData = [
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"workspace_metrics","args":{"days":7}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":5,"totalTokenCount":16}}',
            "",
          ].join("\n\n");
          return { data: Readable.from([sseData]) };
        }
        return {
          data: {
            candidates: [{ content: { parts: [{ functionCall: { name: "workspace_metrics", args: { days: 90 } } }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
          },
        };
      };

      const gemGen = await gemAdapter.generate(
        { apiKey: "mock", baseUrl: "https://mock.gemini.local/v1beta" },
        { modelIdentifier: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }], tools: sampleTools, useTools: true }
      );
      assert.strictEqual(gemGen.toolCalls[0].function.name, "workspace_metrics");
      assert.strictEqual(JSON.parse(gemGen.toolCalls[0].function.arguments).days, 90);

      const gemStream = await gemAdapter.stream(
        { apiKey: "mock", baseUrl: "https://mock.gemini.local/v1beta" },
        { modelIdentifier: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }], tools: sampleTools, useTools: true }
      );
      assert.strictEqual(gemStream.toolCalls[0].function.name, "workspace_metrics");
      assert.strictEqual(JSON.parse(gemStream.toolCalls[0].function.arguments).days, 7);
    } finally {
      realAxios.post = origAxiosPost;
    }

    // 17c. Capability & cost-aware automatic model routing
    const phase3MockModels = [
      {
        providerKey: "compat",
        modelIdentifier: "non-tool-cheap",
        availabilityStatus: "available",
        providerStatus: "connected",
        categories: ["general", "fast", "reasoning"],
        capabilities: { tools: false, vision: false, reasoning: true },
        contextWindow: 16000,
        pricing: { inputPer1M: 0.05, outputPer1M: 0.1, source: "configured" },
        sortOrder: 1,
      },
      {
        providerKey: "openrouter",
        modelIdentifier: "fast-tool-model",
        availabilityStatus: "available",
        providerStatus: "connected",
        categories: ["general", "fast"],
        capabilities: { tools: true, vision: false, reasoning: false },
        contextWindow: 128000,
        pricing: { inputPer1M: 0.1, outputPer1M: 0.3, source: "configured" },
        sortOrder: 10,
      },
      {
        providerKey: "openrouter",
        modelIdentifier: "deep-reasoning-model",
        availabilityStatus: "available",
        providerStatus: "connected",
        categories: ["reasoning", "coding"],
        capabilities: { tools: true, vision: true, reasoning: true },
        contextWindow: 1000000,
        pricing: { inputPer1M: 2.0, outputPer1M: 10.0, source: "configured" },
        sortOrder: 20,
      },
    ];

    const routedToolFast = await selectAutomaticModel(null, {
      preferredCategory: "fast",
      requiresTools: true,
      preferLowCost: true,
      modelsOverride: phase3MockModels,
    });
    assert.strictEqual(routedToolFast.modelIdentifier, "fast-tool-model", "Non-tool model must be excluded when requiresTools: true");

    const routedHeavyReasoning = await selectAutomaticModel(null, {
      preferredCategory: "reasoning",
      requiresTools: true,
      requiresReasoning: true,
      estimatedPromptTokens: 200000,
      modelsOverride: phase3MockModels,
    });
    assert.strictEqual(routedHeavyReasoning.modelIdentifier, "deep-reasoning-model", "Must filter out smaller context models and select reasoning model");

    // 17d. Zero-bloat rolling context compaction + explicit memory gate
    const compConv = await db.repo("Conversation").create({
      organizationId: loginRegPriv.data.user.organizationId,
      userId: loginRegPriv.data.user.id,
      title: "Compaction Verification",
      metadata: {},
    });
    const longHistory = [];
    for (let i = 0; i < 28; i++) {
      longHistory.push({
        _id: `msg_comp_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content:
          i === 0
            ? "Strict requirement: MUST always preserve CONSTRAINT_TOKEN_9981 in every final checklist."
            : `Routine conversation turn #${i} discussing architecture checkpoints.`,
      });
    }
    const compOut = await prepareCompactedHistory({
      conversation: compConv,
      historyMessages: longHistory,
      systemPromptBase: "System base",
      userMessage: "Current turn",
      maxHistory: 16,
      contextWindow: 128000,
      persistMetadataFn: async (meta) => {
        await db.repo("Conversation").updateOne({ _id: compConv._id }, { metadata: meta });
        compConv.metadata = meta;
      },
    });
    assert.strictEqual(compOut.compacted, true);
    assert.strictEqual(compOut.messagesForHistory.length, 6, "Must retain recent 6 messages verbatim");
    assert(compOut.compactionSummary.includes("CONSTRAINT_TOKEN_9981"), "Compaction summary must preserve early constraint");
    assert(compOut.compactionSummary.length <= MAX_COMPACTION_SUMMARY_CHARS, "Compaction summary must stay <= 1500 chars");
    const savedCompConv = await db.repo("Conversation").findById(compConv._id);
    assert.strictEqual(savedCompConv.metadata.compactedCount, 22);
    assert.strictEqual(savedCompConv.metadata.compactedUpToMessageId, "msg_comp_21");

    const regSettingsCheck = await axios.get(`${base}/api/user/settings`, regAuth);
    assert.strictEqual(
      Boolean(regSettingsCheck.data.settings.allowCrossConversationMemory),
      false,
      "Cross-conversation memory must default to false"
    );

    console.log("PASS 17: Multi-provider tool parity, capability/cost routing, and zero-bloat context compaction");

    // 18. Phase 4: Bounded Specialist Delegation (depth=0/1) & Offline Eval Harness
    const { execFileSync } = require("child_process");
    const phase4AgentsRes = await axios.get(`${base}/api/agents`, regAuth);
    const researchSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-research");
    const automateSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-automate");
    const coreSpec = phase4AgentsRes.data.agents.find((a) => a.slug === "zytherion-core");
    assert.strictEqual(researchSpec?.toolPermissions?.specialistDelegation, true);
    assert.strictEqual(automateSpec?.toolPermissions?.specialistDelegation, true);
    assert.strictEqual(Boolean(coreSpec?.toolPermissions?.specialistDelegation), false);

    // Depth 0 specialist delegation executes single-shot bounded inference (mocked axios)
    const origPostPhase4 = realAxios.post;
    try {
      realAxios.post = async (url, payload) => {
        if (String(url).includes("/chat/completions")) {
          assert(!payload.tools || payload.tools.length === 0, "Specialist turn must not receive tools");
          assert(payload.max_tokens <= 800, "Specialist max_tokens must be capped <= 800");
          return {
            data: {
              choices: [{ message: { content: "Verified specialist code synthesis." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
            },
          };
        }
        return origPostPhase4(url, payload);
      };

      const depth0Res = await executeCapability(
        "delegate_specialist",
        { specialistSlug: "zytherion-code", task: "Verify array bounds handling in binary search helper." },
        {
          organizationId: loginRegPriv.data.user.organizationId,
          userId: loginRegPriv.data.user.id,
          userRole: "owner",
          agent: researchSpec,
          delegationDepth: 0,
          isPlatformAdmin: false,
        }
      );
      assert.strictEqual(depth0Res.ok, true);
      assert(depth0Res.text.includes("[SPECIALIST_OUTPUT: Zytherion Code]"));
      assert(depth0Res.text.includes("Verified specialist code synthesis."));

      // Depth >= 1 must be strictly blocked with DELEGATION_DEPTH_EXCEEDED
      const depth1Res = await executeCapability(
        "delegate_specialist",
        { specialistSlug: "zytherion-code", task: "Attempt recursive nested specialist call." },
        {
          organizationId: loginRegPriv.data.user.organizationId,
          userId: loginRegPriv.data.user.id,
          userRole: "owner",
          agent: researchSpec,
          delegationDepth: 1,
          isPlatformAdmin: false,
        }
      );
      assert.strictEqual(depth1Res.ok, false);
      assert.strictEqual(depth1Res.code, "DELEGATION_DEPTH_EXCEEDED");
    } finally {
      realAxios.post = origPostPhase4;
    }

    // Run offline evaluation runner as subprocess and verify clean exit & 10/10 score
    const evalOutput = execFileSync("node", [path.join(__dirname, "evals", "runEvals.js")], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
    });
    assert(evalOutput.includes("TOTAL: 10/10 passed"), `Expected 10/10 offline evals passing, got:\n${evalOutput}`);
    console.log("PASS 18: Bounded depth-1 specialist delegation and offline 10/10 evaluation suite");

    // =========================================================================
    // 19. Release Blocker Remediation Regressions (Phases A–H)
    // =========================================================================
    {
    const cryptoNode = require("crypto");
    const { db: runtimeDb, DatabaseManager } = require("../src/db/database");
    const { getMongooseModels } = require("../src/db/schemas");
    const { generateRefreshToken } = require("../src/security/auth");
    const { unregisterCapability } = require("../src/capabilities/registry");
    const { runWithTimeoutAndSignal } = require("../src/capabilities/toolPipeline");

    // Phase A (5 checks): Production fail-closed validation & zero LocalStore fallback
    assert.throws(
      () => configEnv.validateRuntimeSecurityConfig({ nodeEnv: "production", mongoUri: "" }),
      (e) => e.code === "INVALID_PRODUCTION_CONFIG" && /MONGO_URI/i.test(e.message),
      "Production mode must fail closed when MONGO_URI is missing"
    );
    assert.throws(
      () =>
        configEnv.validateRuntimeSecurityConfig({
          nodeEnv: "production",
          mongoUri: "mongodb://127.0.0.1:27017/test",
          jwtSecret: "zytherion-dev-jwt-secret",
          refreshTokenSecret: "strong-prod-refresh-secret-9999",
          credentialEncryptionKey: "strong-prod-cred-key-9999",
        }),
      (e) => e.code === "INVALID_PRODUCTION_CONFIG" && /JWT_SECRET/i.test(e.message),
      "Production mode must reject known dev JWT_SECRET"
    );
    assert.throws(
      () =>
        configEnv.validateRuntimeSecurityConfig({
          nodeEnv: "production",
          mongoUri: "mongodb://127.0.0.1:27017/test",
          jwtSecret: "strong-prod-jwt-secret-9999",
          refreshTokenSecret: "zytherion-dev-refresh-secret",
          credentialEncryptionKey: "strong-prod-cred-key-9999",
        }),
      (e) => e.code === "INVALID_PRODUCTION_CONFIG" && /REFRESH_TOKEN_SECRET/i.test(e.message),
      "Production mode must reject known dev REFRESH_TOKEN_SECRET"
    );
    assert.throws(
      () =>
        configEnv.validateRuntimeSecurityConfig({
          nodeEnv: "production",
          mongoUri: "mongodb://127.0.0.1:27017/test",
          jwtSecret: "strong-prod-jwt-secret-9999",
          refreshTokenSecret: "strong-prod-refresh-secret-9999",
          credentialEncryptionKey: "short",
        }),
      (e) => e.code === "INVALID_PRODUCTION_CONFIG" && /CREDENTIAL_ENCRYPTION_KEY/i.test(e.message),
      "Production mode must reject missing/weak CREDENTIAL_ENCRYPTION_KEY"
    );
    {
      const prevEnv = {
        nodeEnv: configEnv.nodeEnv,
        mongoUri: configEnv.mongoUri,
        jwtSecret: configEnv.jwtSecret,
        refreshTokenSecret: configEnv.refreshTokenSecret,
        hasDedicatedEncryptionKey: configEnv.hasDedicatedEncryptionKey,
        rawCred: process.env.CREDENTIAL_ENCRYPTION_KEY,
      };
      try {
        configEnv.nodeEnv = "production";
        configEnv.mongoUri = "";
        configEnv.jwtSecret = "strong-prod-jwt-secret-9999";
        configEnv.refreshTokenSecret = "strong-prod-refresh-secret-9999";
        configEnv.hasDedicatedEncryptionKey = true;
        process.env.CREDENTIAL_ENCRYPTION_KEY = "strong-prod-cred-key-9999";
        const prodDbTest = new DatabaseManager();
        await assert.rejects(
          () => prodDbTest.connect(),
          /INVALID_PRODUCTION_CONFIG|MONGO_URI is required/i,
          "DatabaseManager.connect must refuse LocalStore fallback in production"
        );
        assert.strictEqual(prodDbTest.localStore, null);
      } finally {
        configEnv.nodeEnv = prevEnv.nodeEnv;
        configEnv.mongoUri = prevEnv.mongoUri;
        configEnv.jwtSecret = prevEnv.jwtSecret;
        configEnv.refreshTokenSecret = prevEnv.refreshTokenSecret;
        configEnv.hasDedicatedEncryptionKey = prevEnv.hasDedicatedEncryptionKey;
        if (prevEnv.rawCred === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
        else process.env.CREDENTIAL_ENCRYPTION_KEY = prevEnv.rawCred;
      }
    }

    // Phase B: Schema index verification & legacy missing-archived conversation compatibility
    const convIndexes = getMongooseModels().Conversation.schema.indexes();
    const hasUniqueUserIdOnly = convIndexes.some(
      ([fields, opts]) => fields && fields.userId === 1 && Object.keys(fields).length === 1 && opts?.unique === true
    );
    assert.strictEqual(hasUniqueUserIdOnly, false, "Conversation schema must NOT have unique userId_1 index");
    const legacyConv = await runtimeDb.repo("Conversation").create({
      organizationId: login1.data.user.organizationId,
      userId: login1.data.user.id,
      title: "Legacy No-Archived Flag",
      experienceMode: "personal",
    });
    // Explicitly remove archived to simulate unmigrated legacy document
    await runtimeDb.repo("Conversation").updateOne({ _id: legacyConv._id }, { archived: undefined });
    const convListAfterLegacy = await axios.get(`${base}/api/conversations`, auth1);
    assert(
      convListAfterLegacy.data.conversations.some((c) => String(c.id) === String(legacyConv._id)),
      "Legacy conversation without explicit archived=false must still load within owning org"
    );

    // Phase C: Tool timeout AbortController propagation & cleanup
    {
      let listenerCountDelta = 0;
      const parentCtrl = new AbortController();
      const origAdd = parentCtrl.signal.addEventListener.bind(parentCtrl.signal);
      const origRemove = parentCtrl.signal.removeEventListener.bind(parentCtrl.signal);
      parentCtrl.signal.addEventListener = (...a) => {
        listenerCountDelta++;
        return origAdd(...a);
      };
      parentCtrl.signal.removeEventListener = (...a) => {
        listenerCountDelta--;
        return origRemove(...a);
      };

      const okVal = await runWithTimeoutAndSignal(async (sig) => {
        assert.strictEqual(sig.aborted, false);
        return { ok: true, n: 42 };
      }, 500, parentCtrl.signal);
      assert.strictEqual(okVal.n, 42);
      assert.strictEqual(listenerCountDelta, 0, "Normal completion must remove parent abort listener");

      const parentAbortPromise = runWithTimeoutAndSignal(
        (sig) =>
          new Promise((_, reject) => {
            sig.addEventListener("abort", () => reject(new Error("aborted_inside_fn")), { once: true });
          }),
        2000,
        parentCtrl.signal
      );
      setTimeout(() => parentCtrl.abort(new Error("user_stopped")), 20);
      await assert.rejects(() => parentAbortPromise, (err) => err.code === "request_aborted");
      assert.strictEqual(listenerCountDelta, 0, "Parent abort must remove parent abort listener");

      const freshParent = new AbortController();
      let observedTimeoutAbort = false;
      registerCapability({
        id: "test_hang_http_tool",
        category: "test",
        displayName: "Test Hang HTTP Tool",
        description: "Test hanging tool",
        permissions: {},
        limits: { timeoutMs: 40, maxResultChars: 500, maxCallsPerTurn: 2 },
        inputSchema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return new Promise((_resolve, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                observedTimeoutAbort = true;
                const cancelErr = new Error("canceled by timeout");
                cancelErr.name = "AbortError";
                reject(cancelErr);
              },
              { once: true }
            );
          });
        },
      });
      try {
        const timeoutRes = await executeCapability(
          "test_hang_http_tool",
          {},
          {
            organizationId: login1.data.user.organizationId,
            userId: login1.data.user.id,
            userRole: "owner",
            signal: freshParent.signal,
            isPlatformAdmin: true,
          }
        );
        assert.strictEqual(observedTimeoutAbort, true, "Tool timeout must abort scoped execution signal");
        assert.strictEqual(timeoutRes.ok, false);
        assert.strictEqual(timeoutRes.code, "TOOL_TIMEOUT");
        assert.strictEqual(freshParent.signal.aborted, false, "Tool timeout must not abort parent request signal");
      } finally {
        unregisterCapability("test_hang_http_tool");
      }
    }

    // Phase D & E: Multi-member org ownership for custom agents & personal projects
    const memberEmail = `member-${Date.now()}@zytherion.ai`;
    const member2Email = `member2-${Date.now()}@zytherion.ai`;
    const regMember1 = await axios.post(`${base}/api/auth/register`, {
      name: "Member One",
      email: memberEmail,
      password: strongPass,
    });
    const regMember2 = await axios.post(`${base}/api/auth/register`, {
      name: "Member Two",
      email: member2Email,
      password: strongPass,
    });
    const loginM1 = await axios.post(`${base}/api/auth/login`, { email: memberEmail, password: strongPass });
    const loginM2 = await axios.post(`${base}/api/auth/login`, { email: member2Email, password: strongPass });

    // Attach both members as regular "member" in Zytherion org (testing shared org boundaries)
    const orgIdShared = login1.data.user.organizationId;
    const m1UserId = loginM1.data.user.id;
    const m2UserId = loginM2.data.user.id;
    await runtimeDb.repo("OrganizationMembership").create({
      organizationId: orgIdShared,
      userId: m1UserId,
      role: "member",
      status: "active",
    });
    await runtimeDb.repo("OrganizationMembership").create({
      organizationId: orgIdShared,
      userId: m2UserId,
      role: "member",
      status: "active",
    });
    const m1SharedHeaders = {
      headers: {
        Authorization: `Bearer ${loginM1.data.accessToken}`,
        "X-Organization-Id": orgIdShared,
      },
    };
    const m2SharedHeaders = {
      headers: {
        Authorization: `Bearer ${loginM2.data.accessToken}`,
        "X-Organization-Id": orgIdShared,
      },
    };

    // Member 1 cannot escalate specialistDelegation or inject unknown permission keys
    const escalateCreateRes = await axios.post(
      `${base}/api/agents`,
      {
        name: "EscAgent",
        systemInstructions: "Test",
        toolPermissions: { specialistDelegation: true },
      },
      { ...m1SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(escalateCreateRes.status, 403);

    const unknownPermRes = await axios.post(
      `${base}/api/agents`,
      {
        name: "BadPermAgent",
        systemInstructions: "Test",
        toolPermissions: { rootShell: true },
      },
      { ...m1SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(unknownPermRes.status, 400);

    const m1AgentCreate = await axios.post(
      `${base}/api/agents`,
      {
        name: "M1 Personal Helper",
        experienceScope: "personal",
        systemInstructions: "Assist M1 only.",
        toolPermissions: { webSearch: true },
      },
      m1SharedHeaders
    );
    const m1AgentId = m1AgentCreate.data.agent.id;

    // Member 2 cannot edit Member 1's custom agent (403)
    const m2EditM1Agent = await axios.put(
      `${base}/api/agents/${m1AgentId}`,
      { name: "Hijacked" },
      { ...m2SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(m2EditM1Agent.status, 403);

    // Non-admin cannot modify built-in system agent even via model fields; admin cannot overwrite built-in toolPermissions
    const builtInId = agentsRes.data.agents.find((a) => a.isBuiltIn)?.id;
    const m1EditBuiltIn = await axios.put(
      `${base}/api/agents/${builtInId}`,
      { modelId: "openai/gpt-4o" },
      { ...m1SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(m1EditBuiltIn.status, 403);
    const adminEditBuiltInPerms = await axios.put(
      `${base}/api/agents/${builtInId}`,
      { toolPermissions: { specialistDelegation: true } },
      { ...auth1, validateStatus: () => true }
    );
    assert.strictEqual(adminEditBuiltInPerms.status, 400);

    // Phase E: Personal project strict ownerUserId + legacy missing ownerUserId guard
    const m1Proj = await axios.post(
      `${base}/api/projects`,
      { name: "M1 Secret Personal", experienceMode: "personal" },
      m1SharedHeaders
    );
    const m1ProjId = m1Proj.data.project.id;
    const m2EditProj = await axios.put(
      `${base}/api/projects/${m1ProjId}`,
      { name: "Tampered" },
      { ...m2SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(m2EditProj.status, 403);
    const ownerDelPersonalProj = await axios.delete(`${base}/api/projects/${m1ProjId}`, {
      ...auth1,
      validateStatus: () => true,
    });
    assert.strictEqual(ownerDelPersonalProj.status, 403, "Org owner must not edit/delete another user's personal project");
    const m1DelOwnProj = await axios.delete(`${base}/api/projects/${m1ProjId}`, m1SharedHeaders);
    assert.strictEqual(m1DelOwnProj.status, 200);

    const legacyOrphanProj = await runtimeDb.repo("Project").create({
      organizationId: orgIdShared,
      name: "Legacy Orphan Project",
      experienceMode: "business",
      archived: false,
    });
    const m1EditOrphanProj = await axios.put(
      `${base}/api/projects/${legacyOrphanProj._id}`,
      { name: "Member Claim" },
      { ...m1SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(m1EditOrphanProj.status, 403);

    // Phase F: Hashed refresh token storage, rotation, legacy transition, logout-all revocation & forgot-password parity
    const loginM1Fresh = await axios.post(`${base}/api/auth/login`, { email: memberEmail, password: strongPass });
    const rawM1Refresh = loginM1Fresh.data.refreshToken;
    const storedM1User = await runtimeDb.repo("User").findById(m1UserId);
    assert.notStrictEqual(storedM1User.refreshToken, rawM1Refresh, "Stored refreshToken must never be plaintext");
    assert.strictEqual(storedM1User.refreshToken, hashToken(rawM1Refresh), "Stored refreshToken must be SHA-256 hex digest");

    const refreshRes1 = await axios.post(`${base}/api/auth/refresh`, { refreshToken: rawM1Refresh });
    assert.strictEqual(refreshRes1.status, 200);
    assert(refreshRes1.data.accessToken);
    assert(refreshRes1.data.refreshToken && refreshRes1.data.refreshToken !== rawM1Refresh, "Refresh must rotate token");

    const replayOldRefresh = await axios.post(
      `${base}/api/auth/refresh`,
      { refreshToken: rawM1Refresh },
      { validateStatus: () => true }
    );
    assert.strictEqual(replayOldRefresh.status, 401, "Replaying rotated-out refresh token must fail");

    // Legacy plaintext refresh token transition
    const legacyRawToken = generateRefreshToken(m1UserId);
    await runtimeDb.repo("User").updateOne({ _id: m1UserId }, { refreshToken: legacyRawToken });
    const legacyRefreshRes = await axios.post(`${base}/api/auth/refresh`, { refreshToken: legacyRawToken });
    assert.strictEqual(legacyRefreshRes.status, 200);
    const upgradedUser = await runtimeDb.repo("User").findById(m1UserId);
    assert.strictEqual(
      upgradedUser.refreshToken,
      hashToken(legacyRefreshRes.data.refreshToken),
      "Legacy plaintext token must rotate cleanly to SHA-256 hash"
    );

    // logout-all-devices invalidates refresh token completely
    await axios.post(
      `${base}/api/user/logout-all-devices`,
      {},
      { headers: { Authorization: `Bearer ${legacyRefreshRes.data.accessToken}` } }
    );
    const postLogoutRefresh = await axios.post(
      `${base}/api/auth/refresh`,
      { refreshToken: legacyRefreshRes.data.refreshToken },
      { validateStatus: () => true }
    );
    assert.strictEqual(postLogoutRefresh.status, 401);

    // forgot-password normalized output parity across registered and unregistered emails
    const forgotReg = await axios.post(`${base}/api/auth/forgot-password`, { email: memberEmail });
    const forgotUnreg = await axios.post(`${base}/api/auth/forgot-password`, {
      email: `nonexistent-${Date.now()}@zytherion.ai`,
    });
    assert.strictEqual(forgotReg.status, 200);
    assert.strictEqual(forgotUnreg.status, 200);
    assert.strictEqual(forgotReg.data.message, forgotUnreg.data.message);

    // Phase G: Upload MIME, SVG & magic-byte validation
    const uploadConv = await axios.post(`${base}/api/conversations`, { title: "Upload Security Check" }, auth1);
    const uploadConvId = uploadConv.data.conversation.id;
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
    assert.strictEqual(binaryAsTxtReject.status, 400);

    // Valid PNG magic bytes accepted
    const validPngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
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
      ...m1SharedHeaders,
      validateStatus: () => true,
    });
    assert.strictEqual(nonAdminGetRefresh.status, 403);
    const nonAdminPostRefresh = await axios.post(
      `${base}/api/models/default?refresh=true`,
      { providerKey: "openrouter", modelId: "openai/gpt-4o-mini" },
      { ...m1SharedHeaders, validateStatus: () => true }
    );
    assert.strictEqual(nonAdminPostRefresh.status, 403);
    const adminGetRefresh = await axios.get(`${base}/api/models?refresh=true`, auth1);
    assert.strictEqual(adminGetRefresh.status, 200);
    console.log("PASS 19: Release blocker security, auth, timeout, upload & ownership regressions (Phases A-H)");
    }

    // =========================================================================
    // 20. Auto-Model Context Window Compaction & Resilience (Phase I)
    // =========================================================================
    {
    const cryptoNode = require("crypto");
    const { db: runtimeDb } = require("../src/db/database");
    const { executeAgentTurn, resolveCompactionContextWindow } = require("../src/agents/agentExecutor");
    const compactOrgId = login2.data.user.organizationId;
    const compactUserId = login2.data.user.id;
    // Ensure hermetic connected OpenAI provider entry exists for compactOrgId (skips remote OpenRouter catalog check)
    const existingCompactProv = await runtimeDb.repo("AIProvider").findOne({
      organizationId: compactOrgId,
      providerKey: "openai",
    });
    if (existingCompactProv) {
      await runtimeDb.repo("AIProvider").updateOne(
        { _id: existingCompactProv._id },
        { enabled: true, status: "connected", encryptedApiKey: encryptSecret("sk-mock-compact-openai") }
      );
    } else {
      await runtimeDb.repo("AIProvider").create({
        organizationId: compactOrgId,
        providerKey: "openai",
        displayName: "OpenAI",
        enabled: true,
        status: "connected",
        encryptedApiKey: encryptSecret("sk-mock-compact-openai"),
      });
    }
    // Register a small-window verified-available custom model for deterministic auto-routing in org2
    await runtimeDb.repo("AIModel").create({
      organizationId: compactOrgId,
      providerKey: "openai",
      modelIdentifier: "tiny-context-auto-model",
      displayName: "Tiny Context Auto Model",
      categories: ["general"],
      capabilities: { streaming: true, tools: true, vision: false, reasoning: false, jsonMode: true },
      contextWindow: 4096,
      maxOutputTokens: 1024,
      pricing: { inputPer1M: 0.01, outputPer1M: 0.01, source: "configured" },
      availabilityStatus: "available",
      enabled: true,
      sortOrder: 1,
    });
    // Seed default catalog for compactOrgId first, then disable all other models for clean auto-routing isolation
    const { listModels: listCompactModels } = require("../src/providers/modelRegistry");
    await listCompactModels(compactOrgId);
    const org2Models = await runtimeDb.repo("AIModel").find({ organizationId: compactOrgId });
    for (const mod of org2Models) {
      if (mod.modelIdentifier !== "tiny-context-auto-model") {
        await runtimeDb.repo("AIModel").updateOne({ _id: mod._id }, { enabled: false });
      }
    }
    const autoWin = await resolveCompactionContextWindow({
      organizationId: compactOrgId,
      userId: compactUserId,
      requestedModelId: "auto",
      selectionMode: "auto",
      agent: { category: "general", modelSelectionMode: "auto" },
    });
    assert.strictEqual(
      autoWin,
      4096,
      "Auto-model compaction contextWindow must reflect selected model (4096), not 128000"
    );

    const longConv = await runtimeDb.repo("Conversation").create({
      organizationId: compactOrgId,
      userId: compactUserId,
      title: "Compact Window Verification",
      experienceMode: "personal",
      archived: false,
      metadata: {},
    });
    const longHistory = [];
    for (let i = 0; i < 20; i++) {
      longHistory.push({
        _id: cryptoNode.randomBytes(8).toString("hex"),
        role: i % 2 === 0 ? "user" : "assistant",
        content:
          i === 0
            ? "CONSTRAINT: Never delete audit logs. Project code ZYTH-4096. " + "detail ".repeat(120)
            : `Turn ${i} conversation context block ` + "padding ".repeat(110),
      });
    }

    const origCompactPost = realAxios.post;
    let capturedSystemPrompt = "";
    try {
      realAxios.post = async (url, payload) => {
        if (String(url).includes("/chat/completions")) {
          const sysMsg = (payload.messages || []).find((m) => m.role === "system");
          capturedSystemPrompt = sysMsg?.content || "";
          return {
            data: {
              choices: [{ message: { content: "Compacted auto-mode reply OK." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
            },
          };
        }
        return origCompactPost(url, payload);
      };

      const org2Agent = {
        _id: "auto-compact-agent",
        name: "Auto Compactor",
        category: "general",
        systemInstructions: "Be concise.",
        modelSelectionMode: "auto",
        toolPermissions: {},
        contextSettings: { maxHistoryMessages: 24, temperature: 0.2, maxTokens: 512 },
        executionConfig: { allowTools: false, maxToolSteps: 1, showTaskPlan: false },
      };

      const turnOut = await executeAgentTurn({
        organizationId: compactOrgId,
        userId: compactUserId,
        userRole: "owner",
        conversation: longConv,
        agent: org2Agent,
        selectionMode: "auto",
        requestedModelId: "auto",
        historyMessages: longHistory,
        userMessage: "Summarize current constraints and answer briefly.",
        stream: false,
      });
      assert.strictEqual(turnOut.content, "Compacted auto-mode reply OK.");
      assert(
        capturedSystemPrompt.includes("[CONVERSATION_SUMMARY_CHECKPOINT]"),
        "Auto-mode small-window model must trigger compaction checkpoint before inference"
      );
      assert(
        longConv.metadata?.compactionSummary?.length > 0 &&
          longConv.metadata.compactionSummary.length <= 1500,
        "Compacted summary must be persisted compactly <= 1500 chars"
      );
      assert(
        !capturedSystemPrompt.includes("Cross-Org User") && !capturedSystemPrompt.includes("Legacy No-Archived Flag"),
        "Compacted system prompt must not leak other organizations/conversations"
      );

      // Compaction failure fallback must preserve current request and recent turns safely
      const poisonedConv = {
        _id: "poison-conv",
        get metadata() {
          throw new Error("Simulated compaction metadata read fault");
        },
      };
      const recoverableHistory = [
        { role: "user", content: "Earlier valid turn" },
        { role: "assistant", content: "Earlier assistant reply" },
      ];
      let capturedCurrentReqInFallback = "";
      realAxios.post = async (url, payload) => {
        if (String(url).includes("/chat/completions")) {
          const lastUser = (payload.messages || []).slice().reverse().find((m) => m.role === "user");
          capturedCurrentReqInFallback = lastUser?.content || "";
          return {
            data: {
              choices: [{ message: { content: "Fallback turn succeeded." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
            },
          };
        }
        return origCompactPost(url, payload);
      };
      const fallbackTurnOut = await executeAgentTurn({
        organizationId: compactOrgId,
        userId: compactUserId,
        userRole: "owner",
        conversation: poisonedConv,
        agent: org2Agent,
        selectionMode: "auto",
        requestedModelId: "auto",
        historyMessages: recoverableHistory,
        userMessage: "Keep current user request safe after compaction fault.",
        stream: false,
      });
      assert.strictEqual(fallbackTurnOut.content, "Fallback turn succeeded.");
      assert(
        capturedCurrentReqInFallback.includes("Keep current user request safe after compaction fault."),
        "Current user request must be preserved on compaction fallback"
      );
    } finally {
      realAxios.post = origCompactPost;
    }
    console.log("PASS 20: Auto-model context window resolution & bounded compaction (Phase I)");
    }

    console.log("\nALL E2E ARCHITECTURE TESTS PASSED SUCCESSFULLY!");
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (tmpDir && tmpDir.startsWith(os.tmpdir()) && path.basename(tmpDir).startsWith("zytherion-e2e-")) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error("❌ E2E TEST FAILED:", err.response?.data || err);
  process.exit(1);
});
