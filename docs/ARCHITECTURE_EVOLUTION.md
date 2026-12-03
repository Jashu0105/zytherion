# Zytherion AI — Architecture Evolution (Phases 1–4)

Zytherion AI evolves selectively from monolithic tool/executor coupling toward a modular, secure, multi-provider capability architecture designed specifically for **Render Free (512 MB RAM)**, **MongoDB Atlas M0 (512 MB storage)**, **Vercel static frontend**, and **8 GB local development**.

---

## 1. End-to-End Request Cancellation (`AbortSignal`)
- **HTTP/SSE Seam ([src/routes/chatRoutes.js](../src/routes/chatRoutes.js))**: Creates a request-scoped `AbortController` on `/api/chat/stream`, aborting on `res.on("close")` whenever `!res.writableEnded` (cleaned up in `finally`).
- **Propagated Downstream**: `signal` flows through [agentExecutor.js](../src/agents/agentExecutor.js) → [toolPipeline.js](../src/capabilities/toolPipeline.js) / [inferenceService.js](../src/providers/inferenceService.js) → all 5 provider adapters ([baseAdapter.js](../src/providers/baseAdapter.js) `attachStreamAbort` destroys in-flight sockets immediately).
- **Terminal Semantics**: Intentional client cancellation (`code: "request_aborted"`, `recoverable: false`) halts cleanly without triggering fallback loops or writing to closed SSE streams.

## 2. Capability Registry & Staged Tool Execution Pipeline
- **Declarative Registry ([src/capabilities/registry.js](../src/capabilities/registry.js))**: Validates plugin contracts at startup (`id`, `category`, `permissions`, `limits`, `inputSchema`, `execute`) with zero external schema/DI dependencies.
- **Built-In Vetted Capabilities ([src/capabilities/plugins/](../src/capabilities/plugins/))**:
  - `web_search` — Tavily/Serper search (`riskLevel: "read_external"`, `[EXTERNAL_UNTRUSTED_DATA]` wrapped)
  - `attachment_reader` — `FileAttachment` scoped by `organizationId` + `userId`
  - `project_context` — `Project` instructions scoped by `organizationId` + personal ownership
  - `workspace_metrics` — org/role-scoped telemetry aggregates
  - `delegate_specialist` — bounded depth-1 specialist inference helper
- **Staged Pipeline ([src/capabilities/toolPipeline.js](../src/capabilities/toolPipeline.js))**:
  1. **Monotonic Policy & RBAC Guards**: Organization policy (`allowExternalWebSearch`), org role (`owner`/`admin`/`member`/`viewer`), and agent `toolPermissions` are enforced monotonically before execution.
  2. **Strict Schema Validation**: Built-in validator rejects malformed JSON, missing required fields, type violations, and unknown extra properties (`INVALID_TOOL_ARGS`).
  3. **Bounded Runtime & Sanitization**: Isolated `runtimeContext` (never exposing `req`, `process.env`, or raw API keys), `Promise.race` timeouts (`<= 12000 ms`), secret scrubbing (`sanitizeUpstreamMessage`), `maxResultChars` truncation (`[TRUNCATED]`), compact telemetry (`summary <= 200 chars`), and `AuditLog` entries for blocked/failed executions.

## 3. Multi-Provider Tool Parity & Smart Routing
- **Anthropic & Gemini Parity**: [anthropicAdapter.js](../src/providers/adapters/anthropicAdapter.js) (`tools` / `tool_use` / `tool_result`) and [geminiAdapter.js](../src/providers/adapters/geminiAdapter.js) (`functionDeclarations` / `functionCall` / `functionResponse`) now support native function calling in both `generate` and SSE `stream`.
- **Weighted Auto-Routing ([src/providers/modelRegistry.js](../src/providers/modelRegistry.js))**: `selectAutomaticModel` applies strict capability filters (`requiresTools`, `requiresVision`, `requiresReasoning`, `contextWindow >= estimatedPromptTokens`) and scores candidates using verification health, task-category fit, blended rate-card cost efficiency, and bounded rolling latency/error stats (`modelPerfCache`).
- **Role-Safe Error Masking**: Non-admin chat errors never expose internal provider credential state (`NON_ADMIN_UNAVAILABLE_MSG`), preserving full `ProviderError.toDiagnostics()` strictly for platform admins.

## 4. Zero-Bloat Rolling Context Compaction
- **Checkpoint Summaries ([src/agents/contextCompactor.js](../src/agents/contextCompactor.js))**: When history exceeds `65%` of `contextWindow` or `1.5x` `maxHistory`, recent `6` turns remain verbatim and earlier turns compress via a zero-dependency extractive digest (`<= 1500 chars`) stored in `Conversation.metadata.compactionSummary`, preserving early constraints, filenames, and tool outcomes while keeping existing `Message` collections intact.
- **Explicit Memory Gate**: Cross-conversation memory remains disabled by default (`UserPreferences.allowCrossConversationMemory: false`).

## 5. Offline Quality Evaluation Suite (`npm run eval`)
- [tests/evals/fixtures.js](../tests/evals/fixtures.js) & [tests/evals/runEvals.js](../tests/evals/runEvals.js) benchmark **10 offline tasks** across citation provenance, coding syntax, reasoning precision, strict instruction/word-ceiling formatting, and rolling compaction retention at zero API cost.

---

## Registering a New Capability Plugin (<30 Lines)

Create a CommonJS module in `src/capabilities/plugins/exampleTool.js` and add it to `BUILTIN_PLUGINS` in `src/capabilities/registry.js`:

```js
module.exports = {
  id: "json_validator",
  category: "data_analysis",
  displayName: "JSON Validator",
  description: "Validate and pretty-print a small JSON snippet.",
  modelExposed: true,
  permissions: {
    agentFlag: "workspaceMetrics",
    orgPolicyFlag: null,
    allowedOrgRoles: ["owner", "admin", "member"],
    platformAdminOnly: false,
    riskLevel: "compute_safe",
  },
  limits: { timeoutMs: 2000, maxResultChars: 2000, maxCallsPerTurn: 2 },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["rawJson"],
    properties: { rawJson: { type: "string", minLength: 2, maxLength: 2000 } },
  },
  async execute(args) {
    const parsed = JSON.parse(args.rawJson);
    return { ok: true, summary: "Valid JSON", text: JSON.stringify(parsed, null, 2) };
  },
};
```
