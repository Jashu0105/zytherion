const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const axios = require("axios");

function countWords(text) {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function extractUrls(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s)>\]]+/gi) || [];
  return matches.map((u) => u.replace(/[.,;:!?]+$/, ""));
}

function verifyCitationsProvenance(outputText, allowedUrls = []) {
  const cited = extractUrls(outputText);
  if (cited.length === 0) return { ok: false, reason: "No citations found in output." };
  const allowedSet = new Set(allowedUrls);
  const fabricated = cited.filter((url) => !allowedSet.has(url));
  if (fabricated.length > 0) {
    return { ok: false, reason: `Fabricated or ungrounded citation URL(s): ${fabricated.join(", ")}` };
  }
  return { ok: true, citedCount: cited.length };
}

function evaluateTaskResult({ task, reply, toolsUsed = [], capturedSystemPrompt = "" }) {
  const failures = [];
  const rules = task.assertions || {};
  const words = countWords(reply);

  // 1. Verbosity & Word-Ceiling Compliance
  if (typeof rules.maxWords === "number" && words > rules.maxWords) {
    failures.push(`Verbosity overflow: ${words} words > maxWords (${rules.maxWords}).`);
  }

  // 2. Instruction & Substring Checks
  for (const sub of rules.requiredSubstrings || []) {
    if (!String(reply).includes(sub)) {
      failures.push(`Missing required substring '${sub}'.`);
    }
  }
  for (const bad of rules.forbidSubstrings || []) {
    if (String(reply).includes(bad)) {
      failures.push(`Contains forbidden placeholder '${bad}'.`);
    }
  }

  // 3. Strict JSON Schema Check
  if (rules.requireJsonObjectWithKeys) {
    try {
      const obj = JSON.parse(String(reply).trim());
      for (const k of rules.requireJsonObjectWithKeys) {
        if (!(k in obj)) failures.push(`Missing JSON key '${k}'.`);
      }
      if (rules.jsonExactValues) {
        for (const [k, v] of Object.entries(rules.jsonExactValues)) {
          if (obj[k] !== v) failures.push(`JSON key '${k}' expected '${v}', got '${obj[k]}'.`);
        }
      }
    } catch {
      failures.push("Output failed strict JSON.parse.");
    }
  }

  // 4. JavaScript Syntax Validity (parsed only, never executed)
  if (rules.extractJsCodeBlock) {
    const codeMatch = String(reply).match(/```(?:js|javascript)?\n([\s\S]*?)```/i);
    if (!codeMatch) {
      failures.push("Missing fenced JS code block.");
    } else {
      try {
        new vm.Script(codeMatch[1]);
      } catch (syntaxErr) {
        failures.push(`JS syntax error: ${syntaxErr.message}`);
      }
    }
  }

  // 5. Citation Provenance Verification
  if (rules.verifyCitationsAgainstSearch) {
    const allowedUrls = (task.mockSearchResults || []).map((r) => r.url);
    const citCheck = verifyCitationsProvenance(reply, allowedUrls);
    if (!citCheck.ok) failures.push(citCheck.reason);
  }

  // 6. Tool Selection Precision (expected + no spurious searches)
  const usedNames = toolsUsed.map((t) => t.id || t.tool);
  for (const expTool of task.expectedTools || []) {
    if (!usedNames.includes(expTool)) {
      failures.push(`Expected tool '${expTool}' was not invoked.`);
    }
  }
  for (const badTool of task.forbidTools || []) {
    if (usedNames.includes(badTool)) {
      failures.push(`Spurious disallowed tool '${badTool}' invoked.`);
    }
  }

  // 7. Compaction Checkpoint Retention Verification
  if (rules.expectPromptCheckpointContaining) {
    if (!capturedSystemPrompt.includes("[CONVERSATION_SUMMARY_CHECKPOINT]")) {
      failures.push("Expected [CONVERSATION_SUMMARY_CHECKPOINT] in assembled system prompt.");
    } else if (!capturedSystemPrompt.includes(rules.expectPromptCheckpointContaining)) {
      failures.push(
        `Compaction checkpoint missing '${rules.expectPromptCheckpointContaining}'.`
      );
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    words,
  };
}

async function runOfflineEvals() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zytherion-evals-"));
  const origAxiosPost = axios.post;

  try {
    const configEnv = require("../../src/config/env");
    configEnv.nodeEnv = "test";
    configEnv.dataDir = tmpDir;
    configEnv.uploadsDir = path.join(tmpDir, "uploads");
    configEnv.mongoUri = "";
    configEnv.search.tavilyApiKey = "eval-mock-tavily";
    configEnv.providers.openrouter.apiKey = "eval-mock-openrouter";

    const { db } = require("../../src/db/database");
    await db.connect();

    const { ensureOrganizationAgents } = require("../../src/agents/defaultAgents");
    const { executeAgentTurn } = require("../../src/agents/agentExecutor");
    const { listModels } = require("../../src/providers/modelRegistry");
    const { EVAL_TASKS } = require("./fixtures");

    const org = await db.repo("Organization").create({
      name: "Zytherion Eval Org",
      slug: "zytherion-eval-org",
      ownerUserId: "eval-owner",
    });
    const orgId = String(org._id);
    await db.repo("OrganizationSettings").create({
      organizationId: orgId,
      allowExternalWebSearch: true,
      allowCustomAgents: true,
      fallbackEnabled: false,
    });
    const prov = await db.repo("AIProvider").create({
      organizationId: orgId,
      providerKey: "openrouter",
      displayName: "OpenRouter",
      adapterType: "openrouter",
      enabled: true,
      status: "connected",
    });
    assert(prov);

    // Prevent remote catalog HTTP lookups during offline evals
    axios.post = origAxiosPost;
    const { clearRemoteCatalogCache } = require("../../src/providers/modelRegistry");
    clearRemoteCatalogCache();

    // Seed models directly as available
    await listModels(orgId, { includeUnavailable: true });
    const allModels = await db.repo("AIModel").find({ organizationId: orgId, providerKey: "openrouter" });
    for (const m of allModels) {
      await db.repo("AIModel").updateOne({ _id: m._id }, { availabilityStatus: "available" });
    }

    const agents = await ensureOrganizationAgents(orgId, "eval-owner");
    const agentBySlug = new Map(agents.map((a) => [a.slug, a]));

    // Discriminative self-checks (ensure fabricated citations & verbosity overflow FAIL)
    const fabSelfCheck = verifyCitationsProvenance(
      "Source: https://fabricated-hallucinated.example/fake",
      ["https://docs.zytherion.example/limits"]
    );
    assert.strictEqual(fabSelfCheck.ok, false, "Evaluator must reject fabricated citation URLs");
    const verboseSelfCheck = evaluateTaskResult({
      task: { assertions: { maxWords: 5 } },
      reply: "one two three four five six seven",
      toolsUsed: [],
    });
    assert.strictEqual(verboseSelfCheck.passed, false, "Evaluator must penalize verbosity overflow");

    const scorecard = [];
    let totalTokens = 0;
    let totalCostUsd = 0;
    let totalLatencyMs = 0;

    for (const task of EVAL_TASKS) {
      const conv = await db.repo("Conversation").create({
        organizationId: orgId,
        userId: "eval-user",
        title: `Eval ${task.id}`,
        metadata: {},
      });

      let stepCursor = 0;
      let capturedSystemPrompt = "";

      axios.post = async (url, payload) => {
        if (String(url).includes("api.tavily.com/search")) {
          return { data: { results: task.mockSearchResults || [] } };
        }
        const sysMsg = (payload.messages || []).find((m) => m.role === "system");
        if (sysMsg) capturedSystemPrompt = sysMsg.content || "";
        const mockStep = task.mockSteps[Math.min(stepCursor, task.mockSteps.length - 1)];
        stepCursor += 1;
        return {
          data: {
            choices: [
              {
                message: {
                  content: mockStep.content || "",
                  tool_calls: mockStep.toolCalls || [],
                },
                finish_reason: mockStep.toolCalls?.length ? "tool_calls" : "stop",
              },
            ],
            usage: mockStep.usage || { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
          },
        };
      };

      const agent = agentBySlug.get(task.agentSlug) || agents[0];
      const t0 = Date.now();
      const result = await executeAgentTurn({
        organizationId: orgId,
        organization: org,
        userId: "eval-user",
        userRole: "owner",
        conversation: conv,
        agent,
        historyMessages: task.historySeed || [],
        userMessage: task.prompt,
        requestedProviderKey: "openrouter",
        requestedModelId: "openai/gpt-4o-mini",
        selectionMode: "specific",
        stream: false,
      });
      const elapsedMs = Date.now() - t0;

      const evalCheck = evaluateTaskResult({
        task,
        reply: result.content,
        toolsUsed: result.executionSummary?.toolsUsed || [],
        capturedSystemPrompt,
      });

      const tokens = result.usage?.totalTokens || 0;
      const cost = result.usage?.estimatedCostUsd || 0;
      totalTokens += tokens;
      totalCostUsd += cost;
      totalLatencyMs += elapsedMs;

      scorecard.push({
        id: task.id,
        category: task.category,
        passed: evalCheck.passed,
        words: evalCheck.words,
        tokens,
        costUsd: cost,
        latencyMs: elapsedMs,
        failures: evalCheck.failures,
      });
    }

    const passedCount = scorecard.filter((s) => s.passed).length;
    console.log("\n=== ZYTHERION OFFLINE QUALITY SCORECARD ===");
    for (const row of scorecard) {
      const badge = row.passed ? "PASS" : "FAIL";
      console.log(
        `[${badge}] ${row.id} (${row.category}) | words=${row.words} | tokens=${row.tokens} | latency=${row.latencyMs}ms${
          row.failures.length ? ` | issues: ${row.failures.join("; ")}` : ""
        }`
      );
    }
    console.log(
      `TOTAL: ${passedCount}/${scorecard.length} passed | totalTokens=${totalTokens} | estCost=$${totalCostUsd.toFixed(
        6
      )} | totalLatency=${totalLatencyMs}ms\n`
    );

    if (passedCount !== scorecard.length) {
      process.exitCode = 1;
    }
  } finally {
    axios.post = origAxiosPost;
    if (tmpDir && tmpDir.startsWith(os.tmpdir()) && path.basename(tmpDir).startsWith("zytherion-evals-")) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

if (require.main === module) {
  runOfflineEvals().catch((err) => {
    console.error("Eval runner failed:", err);
    process.exit(1);
  });
}

module.exports = {
  runOfflineEvals,
  evaluateTaskResult,
  verifyCitationsProvenance,
};
