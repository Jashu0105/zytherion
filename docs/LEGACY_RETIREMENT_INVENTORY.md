# Zytherion legacy retirement inventory

**Review date:** 2026-12-07  
**Scope:** repository files and references currently present in this checkout  
**Phase:** inventory only. No application files were deleted or moved.

## Finding

This checkout has no Rust backend, Axum routes, Leptos application, Rust agent/runtime, Cargo workspace, WASM bundle, WASM bootstrap, Rust test suite, or Rust build/deployment configuration. The current application is the Node/Express service in `server.js`, which also serves the entire `frontend/` directory. Accordingly, there is no candidate that can presently be declared safe to remove. The frontend and backend are not yet replaceable by the stated target architecture.

`package.json` defines `npm start` as `node server.js`; it has no frontend build step. `server.js` connects the database, bootstraps the organization, registers the API routes, serves `frontend/` as static files, and serves `frontend/index.html` at `/`. `vercel.json` contains response headers only; it does not define a build. The architecture document describes a Vercel static frontend and Render backend, but no deployment manifests for a Rust service or WASM frontend are present here.

## Classification

### 1. Safe to remove

**None established.** Removal requires replacement implementation, route/deployment proof, parity evidence, and rollback review. No Rust replacement exists in this checkout.

### 2. Must retain

These files are active runtime/build/deployment/test/data-compatibility dependencies or required assets today. They must remain until a verified replacement and an approved retirement list exist.

| Files | Evidence / reason |
| --- | --- |
| `package.json`, `package-lock.json` | Define and lock the current Node runtime and its libraries. `start` invokes `node server.js`; tests and evals also use npm scripts. |
| `vercel.json` | Current deployment response-header/security policy. No replacement deployment config is present. |
| `server.js` | Current production application entry point, Express middleware, route assembly, database startup, static frontend delivery, and `/` route. |
| `src/config/env.js` | Runtime configuration consumed by server, persistence, auth, and providers. |
| `src/db/database.js`, `src/db/schemas.js` | Mongoose database connection, local/Mongo behavior, collections/models, and existing-data compatibility. |
| `src/security/auth.js`, `src/security/crypto.js`, `src/security/passwordPolicy.js` | Authentication, authorization, throttling, token/secret security, and password policy used by routes and bootstrap. |
| `src/utils/email.js` | Shared normalized-email identity lookup used by auth and account logic. |
| `src/services/orgBootstrap.js`, `src/services/credentialMigration.js`, `src/services/usageService.js` | Startup provisioning, credential migration, audit/usage behavior. Migration logic is data-compatibility-sensitive. |
| `src/routes/authRoutes.js`, `src/routes/userRoutes.js`, `src/routes/orgRoutes.js`, `src/routes/providerRoutes.js`, `src/routes/agentRoutes.js`, `src/routes/conversationRoutes.js`, `src/routes/chatRoutes.js`, `src/routes/usageRoutes.js` | Registered by `server.js`; own the currently exposed API and security boundaries. |
| `src/agents/agentExecutor.js`, `src/agents/defaultAgents.js`, `src/agents/contextCompactor.js`, `src/agents/tools.js` | Current agent runtime, default/custom agents, tool orchestration, and conversation context behavior. |
| `src/providers/providerRegistry.js`, `src/providers/modelRegistry.js`, `src/providers/inferenceService.js`, `src/providers/baseAdapter.js`, `src/providers/adapters/openrouterAdapter.js`, `src/providers/adapters/openaiAdapter.js`, `src/providers/adapters/anthropicAdapter.js`, `src/providers/adapters/geminiAdapter.js`, `src/providers/adapters/openAICompatibleHelper.js`, `src/providers/adapters/compatibleAdapter.js` | Provider credentials, model catalog/routing, inference, streaming, and provider-specific tool calling. |
| `src/capabilities/registry.js`, `src/capabilities/toolPipeline.js`, `src/capabilities/plugins/attachmentReader.js`, `src/capabilities/plugins/delegateSpecialist.js`, `src/capabilities/plugins/projectContext.js`, `src/capabilities/plugins/webSearch.js`, `src/capabilities/plugins/workspaceMetrics.js` | Current plugin registry, permission/schema/rate/timeout enforcement and built-in tools. |
| `frontend/index.html`, `frontend/login.html`, `frontend/forgot-password.html`, `frontend/reset-password.html`, `frontend/profile.html`, `frontend/settings.html` | Current workspace/auth/account pages served by Express. Their route/page flows are not implemented elsewhere. |
| `frontend/api.js`, `frontend/login.js`, `frontend/forgot-password.js`, `frontend/reset-password.js`, `frontend/profile.js`, `frontend/settings.js`, `frontend/script.js`, `frontend/ui.js`, `frontend/theme-init.js` | Current browser application behavior, API calls, UI state, forms, streaming, uploads, export, settings, and navigation. Loaded directly from HTML pages. |
| `frontend/zytherion-theme.css`, `frontend/workspace.css`, `frontend/auth-pages.css`, `frontend/account-pages.css`, `frontend/logo.jpeg` | Styles and brand asset referenced by the current pages. CSS/browser assets may remain in the Rust target, but replacement references must be checked before retirement. |
| `tests/e2e.test.js` | Existing Node integration/contract suite exercises auth, APIs, streaming, security, persistence, migration, providers, agents, projects, attachments, settings, and UI page delivery. It directly imports Node implementation modules. Retain until equivalent replacement tests pass. |
| `tests/evals/fixtures.js`, `tests/evals/runEvals.js` | Existing offline behavior evaluation suite; runner imports Node runtime modules. Retain until replacement evals are established. |
| `scripts/migrate-local-to-mongo.js` | Explicit data migration utility for existing local data and encrypted credentials; do not remove without migration/compatibility evidence. |

### 3. Requires replacement

All active Node application implementation files in the **Must retain** table require Rust equivalents to reach the requested target. The following are the principal replacement groups, not separate permission to remove their source files:

- `server.js`, `src/config/env.js`, and every `src/routes/*.js`: Axum server, middleware, HTTP/API compatibility, SSE, health, error handling, and static/WASM bootstrap delivery.
- `src/db/*.js`, `src/services/*.js`, `scripts/migrate-local-to-mongo.js`: Rust persistence, schema/data compatibility, startup provisioning, credential conversion, and a verified migration path.
- `src/security/*.js`, auth/user/org routes: Rust authN/authZ, RBAC, token/session lifecycle, password reset/verification, rate limiting, secret protection, and security headers.
- `src/agents/*.js`, `src/capabilities/**/*.js`, `src/providers/**/*.js`: Rust agent runtime, bounded tool execution/MCP integration, provider adapters, model selection, and streaming.
- Every `frontend/*.js` module: Rust/Leptos/WASM application state and browser behavior. Keep required HTML/CSS/browser bootstrap where needed; specifically decide whether each page becomes a Leptos route and whether CSS/assets remain shared.
- `tests/e2e.test.js` and `tests/evals/*.js`: replacement Rust/API contract, browser, security, and evaluation coverage before removing the Node baseline.

### 4. Unknown dependency — do not remove

| Files | Unknown or unproven role |
| --- | --- |
| `.gitignore` | May encode current deployment, local database, secret, build, or rollback exclusions. Review against the replacement build before changing. |
| `.vscode/launch.json` | Developer launch configuration may be relied on for local run/debug workflows. No Rust configuration is present. |
| `docs/ARCHITECTURE_EVOLUTION.md` | Documents current architectural behavior and deployment assumptions; it may be stale, but its claims have not been reconciled against production. Keep as historical evidence until reviewed. |
| Any externally managed deployment configuration, environment variables, domains, provider secrets, MongoDB state, or rollback artifact not represented in this repository | Cannot be exhaustively discovered from repository contents. No live deployment was inspected or changed. |

## HTML, CSS, frontend, and build-output inventory

| Candidate | Current finding | Classification |
| --- | --- | --- |
| `frontend/index.html` | Express `/` response and workspace shell; loads `api.js`, `ui.js`, `script.js`, theme/CSS, and jsPDF from CDN. | Must retain; requires Leptos/WASM route/UI replacement before retirement. |
| `frontend/login.html` | Login/registration page and scripts. | Must retain; requires replacement. |
| `frontend/forgot-password.html`, `frontend/reset-password.html` | Password reset flows and scripts. | Must retain; require replacement. |
| `frontend/profile.html`, `frontend/settings.html` | Profile/account/settings pages and `profile.js` / `settings.js`. | Must retain; require replacement. |
| `frontend/*.js` | Nine browser modules listed above; directly loaded by pages and make API calls. | Must retain; requires Rust/WASM behavior replacement. |
| `frontend/*.css`, `frontend/logo.jpeg` | Shared visual assets directly referenced from page markup. | Must retain pending reference audit; some CSS/images can technically remain in Rust app. |
| Generated frontend build output | No `dist/`, `build/`, `pkg/`, WASM file, or generated JS glue found in the repository file inventory. | None to retire. |
| Frontend build scripts | No frontend bundler/compiler/build command in `package.json`; Rust/WASM toolchain config absent. | No existing output production path to validate. |

## API and browser dependency trace

`server.js` registers `/api/health`, `/api/auth/*`, `/api/user/*`, organization/project endpoints, provider/model endpoints, agent endpoints, conversations and attachments, chat JSON/SSE, and usage summary. The route source files and notable endpoints are:

| API area | Source | Examples / coupled functionality |
| --- | --- | --- |
| Health and static pages | `server.js` | `/api/health`, `/`, static `frontend/` delivery. |
| Auth and account lifecycle | `src/routes/authRoutes.js`, `src/routes/userRoutes.js` | register, verify, login, refresh, forgot/reset password, profile, settings, prompts, change password, logout-all, delete account. |
| Organization, RBAC, audit, projects | `src/routes/orgRoutes.js` | org settings, audit logs, project CRUD. |
| Provider and model management | `src/routes/providerRoutes.js` | provider status/config/test, model catalog/config/default. |
| Agents | `src/routes/agentRoutes.js` | organization-scoped list/create/update/delete and permissions. |
| Conversations and attachments | `src/routes/conversationRoutes.js` | conversation CRUD/search/archive, message edit, image attachment validation/storage. |
| Chat and streaming | `src/routes/chatRoutes.js` | `/api/chat`, legacy alias `/chat`, `/api/chat/stream`, cancellation and SSE semantics. |
| Usage | `src/routes/usageRoutes.js`, `src/services/usageService.js` | role-aware usage summary and costs. |

The six HTML pages reference their CSS and JS assets directly. `frontend/index.html` loads `api.js`, `ui.js`, and `script.js`; account pages load `api.js` plus their matching page script; profile/settings load their own application modules. Browser modules reference each other (for example `settings.js` uses `UI` and `apiJson`) and call the API routes above. Navigation links point among `index.html`, `login.html`, and account pages. This is a coupled app, not an independently removable static shell.

The E2E suite fetches the HTML pages, checks external script policy, and exercises the listed endpoints. It also imports modules from `src/` and `scripts/migrate-local-to-mongo.js`, so deleting the Node code would break the existing suite even if a replacement server were added. No Rust E2E contract or browser workflow suite exists here.

## Deployment and runtime dependencies

- **Node runtime:** required by `npm start` and all current server code; dependencies include Express, Mongoose, bcrypt, JWT, rate limiting, validation, Helmet, CORS, Resend, Axios, dotenv, email validation, and UUID.
- **Database:** Mongoose/MongoDB and local persistence behavior are implemented in `src/db/`; exact production data/schema parity needs an explicit Rust compatibility plan. Do not migrate or delete records as part of retirement.
- **Frontend hosting:** repository docs mention Vercel static hosting; `vercel.json` contains headers, while this checkout provides no explicit build/output configuration. `server.js` also serves the frontend itself. Which path is active in each environment remains unverified.
- **Other browser runtime:** `index.html` loads jsPDF from cdnjs; pages load Google Fonts. CSP in `server.js` and `vercel.json` allow these sources. Their continued use or replacement must be decided during the WASM build/security review.
- **External integrations:** provider adapters, email delivery via Resend, and optional web search integrations are backed by current Node modules and environment configuration. No equivalent Rust adapter is present.

## Feature parity status

| Feature | Current Node implementation evidence | Rust replacement in checkout |
| --- | --- | --- |
| Authentication, verification, reset, account lifecycle | Auth and user routes, security helpers, login/reset pages | None |
| Organization, RBAC, audit | Org/auth routes and middleware | None |
| Conversations, message edits, attachments | Conversation routes, database schemas, workspace JS | None |
| Chat, cancellation, streaming | Chat route, agent/provider runtime, workspace JS | None |
| Projects and agents | Org/agent routes, agent runtime, workspace/settings JS | None |
| Providers and model selection | Provider/model registries and adapters, settings JS | None |
| Usage, settings, prompts, export | Usage/user routes and frontend modules | None |
| Security protections | Helmet/CORS, auth middleware, validation, rate limits, scoped tools, credential encryption | None |
| Existing data compatibility | Mongoose schemas, local/Mongo migration, credential migration | None |
| Leptos/WASM UI behavior/bootstrap | Legacy HTML/JS only | None |

This table records repository evidence, not a claim that every feature is bug-free or complete in production. Feature parity is **not demonstrated** for any Rust component because no Rust implementation exists in the checkout.

## Retirement decision and blockers

No retirement list can yet be approved from evidence in this repository. Before proposing files for retirement, implement the Rust/Axum/Leptos replacement, map all current routes and data semantics, replace Node-coupled tests with passing Rust/API/browser/security/build/deployment checks, verify direct and transitive references plus production route compatibility, validate build without each proposed file, and document rollback. Production configuration and deployed routing must also be inspected. No tests/builds were run for this inventory, and no live deployment or database was accessed.

**Rollback:** no files were changed by this inventory, so no rollback action is needed. Future retirement should use a reviewable archive/isolated legacy directory or reversible commit, preserve Node baseline tests and rollback artifacts until replacement checks pass, and require the user's explicit approval of the exact retirement list before removing files.
