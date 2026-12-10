# Zytherion AI — Rust-Native Architecture, Security & Benchmarks

## 1. Crate Architecture (`rust/Cargo.toml` + `zytherion-web`)
All 12 Rust crates strictly enforce `#![forbid(unsafe_code)]`:

1. **`zytherion-kernel`**: Cordis DI container (`Context`, `isolate`, `intercept`, reactive `Pending`->`Active` fibers, LIFO reversible effect unwinding, cascade dependent teardown), typed event bus (`emit`, `parallel`, `serial`, `bail`, `waterfall`), and YAML `ProfileComposition` layer evaluator (`insert`, `patch`, `remove`).
2. **`zytherion-session`**: DeepSeek Harness `SESSION_FORMAT_VERSION = 4` append-only event log, `SurfaceManager` (`Append`/`Replace`), fail-closed `KNOWN_SESSION_EVENT_TYPES` (`ignorable` opt-in), `ToolCallRecovery` (`TOOL_NOT_STARTED`, `TOOL_OUTCOME_UNKNOWN`), `build_fork_seed`, and atomic JSONL persistence with `v0 -> v1 -> v2 -> v3 -> v4` migration chain.
3. **`zytherion-prompt`**: Ordered `PromptSectionSpec` (`HARNESS_IDENTITY` .. `MEMORY`), `complete = true` section superseding, `{{VAR}}` interpolation, and `system-prompt/assemble` waterfall integration.
4. **`zytherion-llm`**: `OpenAiCompatibleAdapter` (OpenRouter/OpenAI/Compatible with OpenRouter `HTTP-Referer`/`X-Title` headers and `OPENROUTER_MAX_TOKENS_CAP = 1500`), native `AnthropicAdapter`, native `GeminiAdapter`, `BlockAssembler`, `PreparedCall`, `$0` free OpenRouter model catalog, and `apply_role_safe` non-admin error masking.
5. **`zytherion-tools`**: Scoped `ToolRegistry`, `jsonschema` input validation, `ExecutionMode::Exclusive` barrier serialization, `tools/pre-execute`/`post-execute` waterfalls, and built-in `web_search` (Tavily/Serper), `attachment_reader`, `project_context`, `workspace_metrics`.
6. **`zytherion-subagent`**: Monotone `delegationDepth` guard (`MAX_DELEGATION_DEPTH = 2`), `ActivationPool` `ChildLock`, `AgentTeamRegistry` task board & mailbox, `JobRegistry` 64KB bounded ring buffer, and topological `WorkflowOrchestrator` DAG.
7. **`zytherion-agent`**: `ReactLoopDriver` multi-step execution loop, rolling `ContextCompactor` (`<= 1500` chars preserving initial constraints), and all 8 built-in Zytherion personas (`zytherion-core`, `zytherion-research`, `zytherion-code`, `zytherion-writer`, `zytherion-analyst`, `zytherion-business`, `zytherion-creator`, `zytherion-automate`).
8. **`zytherion-platform`**: `TypertRouter` multiplexed gateway frames & `Principal` prefix ACL, `AcpRequest`/`AcpResponse` JSON-RPC 2.0 codec, IM normalized envelopes + HMAC-SHA256 webhook verification (`Lark`, `QQ`, `WeCom`, `DingTalk`), traversal-proof `resolve_sandboxed_path`, and `CuaController` / `McpClientAdapter` traits (`ServerlessCuaStub` documenting headless boundary).
9. **`zytherion-security`**: Production fail-closed `RuntimeConfig::from_env()` checks, byte-exact Node AES-256-GCM (`v: 2`, 12B IV, 16B tag) credential vault + key rotation, `bcrypt` cost-12 password compatibility, HS256 JWT access/refresh tokens + SHA-256 refresh hash rotation, and binary image magic-byte validation (`PNG`/`JPEG`/`WEBP`/`GIF`; SVG & PDF rejected).
10. **`zytherion-db`**: Official `mongodb = "3"` Atlas repository across all 14 collections (`autoIndex: false` invariant, zero automatic index DDL), plus non-production atomic `LocalStoreBackend` + `provision_user_workspace()`.
11. **`zytherion-server`**: Axum HTTP + SSE server (`create_router`), Helmet-parity CSP headers, CORS, 8MB limit, CLI (`serve`, `dump-config`, `headless`), serving REST + SSE (`/api/chat/stream`) + Trunk WASM SPA fallback.
12. **`zytherion-web`**: Pure Rust/WASM frontend compiled via Leptos `0.7` (`csr`) + `trunk 0.22.2` to `wasm32-unknown-unknown` (`dist/`), covering `/`, `/login.html`, `/settings.html`, `/profile.html`, `/forgot-password.html`, `/reset-password.html`, dark/light themes, real `ReadableStream` SSE consumer, `pulldown-cmark` HTML-stripped Markdown renderer, admin provider hiding, and responsive `390x844` drawer.

---

## 2. Directly Observed Measurements & Benchmarks
- **Release Server Binary Size (`zytherion-server`, LTO + stripped):** `6.9 MB` (`/Users/jaswanth/Desktop/private-ai/rust/target/release/zytherion-server`)
- **Measured Server Resident Memory (RSS via `ps -eo pid,rss`):**
  - Idle startup RSS: `3,952 KB` (~`3.86 MB`)
  - Post-traffic active session RSS (after WASM delivery, auth, workspace seed bootstrap, LocalStore persistence): `8,624 KB` (~`8.42 MB` — `< 2%` of Render Free `512 MB` budget)
- **WASM Frontend Bundle (`trunk build --release` in `dist/`):**
  - `zytherion-web-*_bg.wasm`: `1.9 MB`
  - `zytherion-web-*.js` (`wasm-bindgen` bootstrapper): `41 KB`
  - Static CSS + brand assets: `~65 KB` (`assets/`)
- **Verification Results:**
  - Rust workspace tests (`cargo test --workspace`): `23/23` passed (`kernel` 5, `session` 4, `prompt` 1, `llm` 3, `tools` 1, `subagent` 1, `agent` 1 unit + `1` 10-task `eval_parity_tests`, `platform` 1, `security` 3, `db` 1, `server` 1 HTTP/SSE E2E)
  - Clippy workspace lint (`cargo clippy --workspace --all-targets`): exit code `0`
  - Node baseline regression (`node tests/e2e.test.js` + `node tests/evals/runEvals.js`): `20/20` E2E + `10/10` offline evals passed
  - Headless Chromium QA on live Rust/WASM (`http://127.0.0.1:4189`): full-bleed `1280x800` workspace (`sidebar 296x800`, `main-workspace 984x800`), mobile `390x844` zero horizontal overflow drawer, auth register/login, dark/light theme, non-admin provider privacy (`Settings -> Providers` hidden), 8 deduplicated workspace models, `0` console errors, `0` failed requests.

---

## 3. Cutover Readiness & Preserved Live Stack
- Existing Node.js application (`server.js`, `src/`, `frontend/`, `vercel.json`) and live MongoDB Atlas / Render / Vercel deployments remain **100% untouched** during verification.
- Deployment-ready cutover manifests added without modifying live production:
  - [`render.rust.yaml`](file:///Users/jaswanth/Desktop/private-ai/render.rust.yaml) — Render native Rust build & start configuration
  - [`vercel.rust.json`](file:///Users/jaswanth/Desktop/private-ai/vercel.rust.json) — Vercel static WASM build, SPA rewrites (`/login.html`, `/settings.html`, `/profile.html`, `/forgot-password.html`, `/reset-password.html`), and `'wasm-unsafe-eval'` CSP policy.
