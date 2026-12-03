# Grounding Lab

Grounding Lab is a full-stack legal and research grounding workbench, API server, and MCP tool host built on **React + Vite + TypeScript**, **Express**, **PostgreSQL (Drizzle ORM)**, and the **Gemini API (`@google/genai`)**.

It pairs an interactive inspection UI with machine-callable REST and Model Context Protocol (MCP) endpoints so both human researchers and autonomous orchestrators (such as NEXUS or LangGraph controllers) can execute grounded searches, run structured legal discovery, audit claims against primary sources, resolve Australian (AGLC4) citations server-side, and benchmark models apples-to-apples against repeatable standards suites.

---

## Key Capabilities

### 1. Multi-Stage Grounding Pipeline (Stages 1 & 2A–2D)
Every search and discovery run executes a transparent, configurable pipeline with per-stage model overrides, timings, and token estimates:
- **Stage 1 — Grounded Retrieval (`single` or `3x fanout`)**: Executes Google Search grounding (plus optional URL Context and Custom Legal API calls).
  - **Hard Domain Filtering (`strictDomains: true`)**: Injects `site:` allowlist and `-site:` exclusion operators directly into search queries and strips any disallowed domains from returned sources.
- **Stage 2A — Structured Extraction**: Extracts schema-validated JSON strictly from retrieved evidence.
- **Stage 2B — Epistemic Audit & Faithfulness**: Maps claims to source indices, flags unsupported assertions, and checks grounding integrity.
- **Stage 2C — Terminology, Concept Discovery & AGLC4 Citation Resolution**: Captures uncapped legal/domain terminology, concepts, and references (retained in full even in `compact` response mode), and runs the **server-side AGLC4 citation resolver** to return structured `resolvedCitations[]` with `.gov.au` / `jade.io` verification flags.
- **Stage 2D — Actionable Follow-Ups**: Generates targeted `nextToolCalls[]` and factually relevant follow-up queries to close coverage gaps.

### 2. Dedicated Stage-1 Legal Discovery (`POST /api/discover/legal`)
A one-call legal discovery preset (3x fan-out + Stages 2A–2D) returning a guaranteed structured JSON schema:
- `legalTerms[]`, `searchPhrases[]`, `searchCombinations[]`, `alternativeTerminology[]`
- `jurisdictions[]`, `legislation[]` (`act`, `sections[]`), `doctrines[]`
- `statutoryLineage[]` (`currentAct`, `currentSections[]`, `predecessorAct`, `predecessorSections[]`, `relationship`)
- `defencesAndExceptions[]`, `limitationPeriods[]`, `excludeTerms[]`
- `leadingAuthorities[]` (`caseName`, `neutralCitation`, `courtLevel`, `bindingStatus`, `verifiedInSources`, `officialDomainVerified` — cross-checked server-side against retrieved sources and `resolvedCitations[]`)
- `factuallyRelevantQueries[]`, `commentary[]`, `coverageGaps[]`, `nextToolCalls[]`

### 3. Repeatable Standards Benchmark Suite (**Standards** Tab + `/api/benchmarks/*`)
Run repeatable apples-to-apples benchmarks across models, depths, and domain policies with full step-by-step transparency:
- **3 Curated Stock Suites**:
  1. `auslaw_legal_discovery` — Australian Legal Discovery + AGLC4 & Hallucination Traps (includes a fabricated `[2022] HCA 999` citation trap).
  2. `ragas_grounding_core` — RAGAS / FACTS Grounding Core (factual faithfulness + non-existent statute trap).
  3. `strict_domain_compliance` — Hard Domain Filter & Exclusion Enforcement (`site:` / `-site:` verification and zero-leak checks).
- **Granular Scoring (0–100)**:
  - **All 5 Stages Scored Individually**: `stage1_retrieval`, `stage2a_extraction`, `stage2b_epistemic`, `stage2c_discovery`, `stage2d_followups` with check-by-check pass/fail evidence.
  - **All 6 Standard Dimensions**: `faithfulness`, `citationAccuracy`, `domainCompliance`, `schemaCompleteness`, `trapResistance`, `efficiency`, plus `overall`.
- **Run A vs. Run B Comparison**: Saved to PostgreSQL (`benchmark_runs`) with side-by-side score deltas and expandable per-stage trace drilldowns (executed queries, stripped blocked sources, extracted JSON, grounded claim counts, AGLC4 citations, and follow-up calls).

### 4. Stateless Streamable HTTP MCP Server (`/mcp`)
Native Model Context Protocol endpoint mounting 3 tools for external agent frameworks:
- `discover_legal_terms`
- `grounded_search`
- `verify_url` (with public HTTP/HTTPS host safety validation)

### 5. Persistent Deep Research Background Agent (`/api/research/*`)
Starts background Gemini Deep Research interactions (`deep-research-preview-04-2026` on `v1beta`) and persists job state in PostgreSQL (`deep_research_jobs`) so server restarts never lose in-flight runs.

### 6. 20/20 Onboard Orchestration Manager (Global Drawer + **Chat** Tab)
An always-available **strictly managerial, non-coding** oversight agent (defaulting to **`gemini-4-neon`**) with full visibility into the running application and live Internet access:
- **Purely Managerial Non-Coding Role**: Monitors live runs, diagnoses pipeline/grounding issues, issues Repair Work Orders to specialist **Repair Sub-Agents** (default **`gemini-4-hydrogen`**), verifies patch compliance, and authorizes Resume (Go) without writing or modifying application source code.
- **Automatic Post-Run & Error Debriefs**: Automatically audits completed search runs, Standards Benchmark suites, follow-ups, tool calls, repeatability checks, Deep Research runs, and errors—or triggers on demand via **Audit Now**.
- **Full 20/20 System Vision**: Inspects active UI config/run/benchmark/orchestration session state, recent PostgreSQL runs/benchmarks/playbooks/Deep Research jobs, live Custom Legal API status, `README.md`, `/api/docs/llm`, MCP tool definitions, built-in prompts, query grammar notes, and stock benchmark rubrics (strictly excluding API keys and secrets).
- **Live Internet Verification**: Equipped with Gemini **Google Search grounding** and **URL Context** (toggleable) to verify citations, statutes, and documentation live on the web.
- **1-Click Executable Fixes**: Returns structured fix recommendations (`patch_config`, `patch_and_rerun`, `run_followup`, `navigate_view`) and—when an orchestration is active or paused—can apply hot-patches directly into the live session and click **Go**.
- **Interactive UI Q&A**: Ask questions from any view via the dockable **Onboard Manager** drawer or the full-screen **Chat** tab, with multi-turn threads automatically saved to PostgreSQL (`chat_messages`).

### 7. Live Orchestration Monitoring, Pause / Hot-Patch / Resume & Autonomous Auto-Heal
Monitor running search pipelines and multi-case Standards Benchmark suites in real time without having to cancel and restart from scratch:
- **Autonomous Manager -> Sub-Agent Self-Healing ("Auto-Heal")**: Enabled by default (`autoHealEnabled: true`, bounded up to 2 attempts per session). When an issue arises mid-flight (Stage 1 zero grounded sources, Stage 1/2 runtime errors, blocked-domain leakage before Stage 2, or low-scoring/errored benchmark cases):
  1. **Pause**: The Onboard Manager (`gemini-4-neon`) pauses the live orchestration (`status: "auto_healing"`).
  2. **Brief & Dispatch**: The Manager writes a concise Repair Work Order and dispatches a scoped Repair Sub-Agent (`gemini-4-hydrogen`) visible live in the **Active Repair Dispatch** card.
  3. **Patch & Verify**: The Repair Sub-Agent computes a minimal allowlisted runtime `configPatch`, and the Manager verifies safety/compliance before applying it.
  4. **Sign-Off & Resume (Go)**: The Manager records the full audit entry (`autoHealHistory[]`) and automatically resumes the pipeline (retrying the affected stage/case cleanly).
- **Live Polling Telemetry**: Watch stage/case timelines, active sub-agent dispatches, elapsed timings, executed query counts, retrieved/stripped source counts, Auto-Heal interventions, and live event logs.
- **Manual Checkpoint Pausing & Hot-Patching**: Click **Pause at Checkpoint** anytime to halt cleanly before the next pipeline stage or benchmark case, apply manual hot-patches in the **Live Maintenance & Hot-Patch** panel, and click **Resume (Go)** or **Abort** cleanly.

### 8. Zero-Sign-In PostgreSQL Persistence & Optional Account Sync
- **Works out of the box without sign-in**: Search history, playbooks, multi-turn chat & onboard manager sessions, Deep Research jobs, and benchmark runs automatically save to and load from PostgreSQL under the default workspace identity (`GROUNDING_LAB_MACHINE_UID`).
- **Machine-to-machine runs appear in history**: Calls authenticated via `X-API-Key` or `/mcp` share the same default workspace history unless scoped to a custom UID.
- **Optional Google Sign-In**: Signing in with Firebase Auth isolates a user's personal workspace from the default workspace. Setting `REQUIRE_AUTH_FOR_HISTORY="true"` enforces sign-in or `X-API-Key` on all history routes.

### 9. Interactive UI Workspaces
- **Console**: Configure prompts, variables, per-stage models, domain allow/block lists, strict mode, JSON schemas, and Custom Legal API integration; inspect grounding metadata, AGLC4 links, epistemic claims, discoveries, and follow-ups.
- **Onboard Manager Drawer** *(top-bar toggle)*: Dockable right-hand workspace with **Live Monitor** (Auto-Heal policy bar for Manager/Sub-Agent models, Active Repair Dispatch card, Auto-Heal Interventions audit trail, Pause / Hot-Patch / Resume / Abort, stage timeline, event stream) and **Debrief & Ask** (auto-debriefs, 1-click fixes, web-grounded interactive Q&A).
- **Standards**: Select benchmark suites/cases, run monitored evaluations with live Auto-Heal and pause/patch/resume support, compare Run A vs. Run B deltas, and drill into every stage's raw evidence.
- **Playbooks**: Save, reuse, import, and export search configurations.
- **Chat**: Full-screen 20/20 Onboard Manager chat (`gemini-4-neon` default) with selectable Gemini models, Google Search grounding, 1-click fix buttons, and PostgreSQL session persistence.
- **Voice**: Real-time Gemini Live audio bridge over WebSockets.
- **Docs / Tool Spec / Export**: Export OpenAPI 3.1 YAML/JSON specs, test tool calls, and view live LLM integration docs (`/api/openapi.yaml`, `/api/docs/llm`).

---

## Prerequisites

- **Node.js 20+** (Node 22 recommended)
- **Gemini API Key** (`GEMINI_API_KEY`) from Google AI Studio
- **PostgreSQL 14+** (optional for browser-only localStorage cache; recommended for full server-side history, benchmarks, Deep Research job recovery, and machine run logging — e.g. local Postgres on `:5433/grounding_lab` or Cloud SQL)

---

## Quick Start (Localhost)

### 1. Install Dependencies
```bash
npm install
```

### 2. Create `.env` from Template
- **macOS / Linux:**
  ```bash
  cp .env.example .env
  ```
- **Windows (PowerShell):**
  ```powershell
  Copy-Item .env.example .env
  ```

### 3. Configure `.env`
Set your Gemini API key and (optionally) port, local Postgres, machine API key, and local AusLaw API:

```env
GEMINI_API_KEY="your-gemini-api-key"

# Port (3000 by default; set 3030 to run on :3030 alongside local controllers)
PORT="3030"

# Local PostgreSQL (recommended: persists history, benchmarks, playbooks, chat, Deep Research jobs)
DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5433/grounding_lab"

# Optional: Machine-to-machine key for backend controllers (:8050 / :8090) & MCP clients
GROUNDING_LAB_API_KEY="change-me-to-a-long-random-secret"

# Optional: Direct local Custom Legal API (e.g. local AusLaw :9025)
ALLOW_LOCAL_CUSTOM_API="true"
CUSTOM_LEGAL_API_BASE_URL="http://127.0.0.1:9025"
CUSTOM_LEGAL_API_KEY=""
```

### 4. Push Database Schema (PostgreSQL)
If connecting to a fresh local PostgreSQL database (for example `:5433/grounding_lab`), create the database and push the Drizzle schema:

```bash
# Example: create database if it does not exist yet
createdb -h 127.0.0.1 -p 5433 -U postgres grounding_lab

# Push tables defined in src/db/schema.ts (uses SQL_HOST/SQL_DB_NAME/SQL_ADMIN_USER/SQL_ADMIN_PASSWORD)
npx drizzle-kit push --config=src/db/drizzle.config.ts
```

> **Note on TCP vs. Unix Sockets:** `src/db/index.ts` supports both `DATABASE_URL` and discrete `SQL_HOST` / `SQL_PORT` / `SQL_USER` / `SQL_PASSWORD` / `SQL_DB_NAME` variables. When `SQL_HOST` is a Unix domain socket path (e.g., `/cloudsql/...`), `SQL_PORT` is automatically ignored so Cloud SQL sockets continue using `.s.PGSQL.5432`, while TCP hosts (`127.0.0.1`, `localhost`, etc.) honor `SQL_PORT`.

### 5. Start the Development Server
```bash
npm run dev
```
Open **http://localhost:3000** (or **http://localhost:3030** if `PORT=3030`).

### 6. Production Build & Start (or Docker)
```bash
npm run build
# macOS / Linux:
NODE_ENV=production npm start
# Windows (PowerShell):
$env:NODE_ENV="production"; npm start
```

Or build and run with Docker:
```bash
docker build -t grounding-lab .
docker run -p 3030:8080 --env-file .env grounding-lab
```

---

## Environment Variables Reference

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Server-side Gemini API key. Never exposed to the browser. |
| `PORT` | `3000` | HTTP server listen port (e.g. `3030` for local controller setups). |
| `PUBLIC_APP_URL` | `""` | Public HTTPS origin used when generating OpenAPI server URLs. |
| `DATABASE_URL` | *(optional)* | Full PostgreSQL connection URI (takes precedence over `SQL_*` vars). |
| `SQL_HOST` | *(optional)* | PostgreSQL hostname or Cloud SQL Unix socket directory. |
| `SQL_PORT` | `5432` | PostgreSQL TCP port (applied to TCP hosts only; ignored for Unix sockets). |
| `SQL_DB_NAME` | *(optional)* | PostgreSQL database name. |
| `SQL_USER` / `SQL_PASSWORD` | *(optional)* | PostgreSQL runtime credentials. |
| `SQL_ADMIN_USER` / `SQL_ADMIN_PASSWORD` | *(optional)* | Admin credentials used by `drizzle-kit` migrations. |
| `GROUNDING_LAB_API_KEY` | `""` | Shared secret for machine callers (`X-API-Key` header, constant-time verified). |
| `GROUNDING_LAB_MACHINE_UID` | `machine:grounding-lab` | Workspace UID used for default no-sign-in history and machine run persistence. |
| `GROUNDING_LAB_MACHINE_EMAIL` | `machine@grounding-lab.local` | Email associated with the default/machine workspace user row. |
| `AUTO_PERSIST_MACHINE_RUNS` | `true` | Set to `"false"` to disable automatic PostgreSQL logging of API/MCP runs. |
| `REQUIRE_AUTH_FOR_HISTORY` | `false` | Set to `"true"` to require Firebase sign-in or `X-API-Key` for history routes. |
| `ALLOW_LOCAL_CUSTOM_API` | `false` | Set to `"true"` on localhost to allow calling local Custom Legal APIs (`127.0.0.1` / `localhost`). |
| `CUSTOM_LEGAL_API_BASE_URL` | `""` | Base URL for an external or local Custom Legal API (e.g. `http://127.0.0.1:9025`). |
| `CUSTOM_LEGAL_API_KEY` | `""` | Optional credential sent to the Custom Legal API. |
| `CUSTOM_LEGAL_API_AUTH_HEADER` | `Authorization` | Header name used when authenticating to the Custom Legal API (`Authorization` or `X-API-Key`). |
| `CUSTOM_LEGAL_API_AUTH_PREFIX` | `Bearer ` | Prefix applied to `CUSTOM_LEGAL_API_KEY` (leave empty for raw API key headers). |
| `CUSTOM_LEGAL_API_TIMEOUT_MS` | `30000` | Request timeout (ms) for Custom Legal API calls. |

---

## PostgreSQL Schema (`src/db/schema.ts`)

| Table | Purpose |
| --- | --- |
| `users` | Workspace and signed-in user accounts (`uid`, `email`, `display_name`). |
| `search_runs` | Persisted grounded search, legal discovery, follow-up, tool, and MCP runs with full config and result JSON. |
| `playbooks` | Reusable saved search/discovery configurations. |
| `chat_messages` | Multi-turn grounded chat history per session. |
| `deep_research_jobs` | Background Deep Research interaction IDs, status, configs, and completed run payloads. |
| `benchmark_runs` | Saved Standards Benchmark Suite runs with per-stage scores, dimension scores, and full case traces for Run A vs. Run B comparison. |

---

## REST API Reference

### Health, OpenAPI & Documentation
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Service health, machine-auth status, Deep Research persistence mode, and MCP path. |
| `GET` | `/api/custom-api/status` | Active Custom Legal API adapter status. |
| `GET` | `/api/openapi.yaml` | OpenAPI 3.1 specification (YAML). |
| `GET` | `/api/openapi.json` | OpenAPI 3.1 specification (JSON). |
| `GET` | `/api/docs/llm` | Machine-readable integration guide (`?format=json` for JSON, Markdown by default). |

### Discovery, Search & Verification
| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/discover/legal` | Stage-1 Legal Discovery preset (3x fan-out or single + Stages 2A–2D + guaranteed schema + AGLC4 `resolvedCitations[]`). |
| `POST` | `/api/search/run` | Execute a full custom grounded search config and auto-persist to PostgreSQL. |
| `POST` | `/api/search/followup` | Execute a follow-up query linked to `parentRunId`. |
| `POST` | `/api/search/verify-url` | Verify a specific claim against a public `http://` or `https://` URL using URL Context. |
| `POST` | `/api/search/benchmark` | Run a single-prompt stage latency/token benchmark. |
| `POST` | `/api/tools/execute` | Machine-callable tool execution endpoint (Dialogflow CX / Vertex AI / agent compatible). |

### Repeatable Standards Benchmark Suites
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/benchmarks/suites` | List available stock benchmark suites and test cases. |
| `POST` | `/api/benchmarks/run` | Execute a suite (or subset via `caseIds[]`), score all 5 stages and 6 dimensions, and persist to `benchmark_runs`. |
| `GET` | `/api/benchmarks/runs` | List saved benchmark runs for apples-to-apples comparison. |
| `DELETE` | `/api/benchmarks/runs/:id` | Delete a saved benchmark run owned by the active workspace/user. |

### Deep Research Background Agent
| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/research/start` | Launch a background Deep Research interaction and persist the job in PostgreSQL. |
| `GET` | `/api/research/:id` | Poll live steps or retrieve the completed run (recovered from PostgreSQL across restarts). |
| `GET` | `/api/research` | List Deep Research jobs for the active workspace/user. |

### Live Orchestration Monitor (Async Polling, Pause, Hot-Patch, Resume & Auto-Heal)
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/orchestration/sessions` | List active and recent monitored orchestration sessions. |
| `GET` | `/api/orchestration/:id` | Poll live stage status, active sub-agent dispatch (`activeSubAgent`), `autoHealHistory[]`, metrics, applied hot-patches, event log, and completed `resultRun` / `resultBenchmark`. |
| `POST` | `/api/orchestration/search/start` | Launch an async monitored search orchestration with Auto-Heal (`autoHealEnabled`, `managerModel`, `repairSubAgentModel`) and pause/patch checkpoints before Stage 1, Stage 2, and Finalize. |
| `POST` | `/api/orchestration/benchmark/start` | Launch an async monitored Standards Benchmark suite with Auto-Heal and a pause/patch checkpoint before every test case. |
| `POST` | `/api/orchestration/:id/pause` | Request a clean pause at the next safe stage or case checkpoint. |
| `POST` | `/api/orchestration/:id/patch` | Apply an allowlisted `configPatch` (models, depth, stages, strictDomains, strictCitations, domains, systemInstruction) to a live or paused session. |
| `POST` | `/api/orchestration/:id/resume` | Resume ("Go") a paused orchestration with all applied hot-patches active. |
| `POST` | `/api/orchestration/:id/auto-heal` | Toggle `enabled` or update `maxAttempts`, `managerModel`, and `repairSubAgentModel` on a live orchestration session. |
| `POST` | `/api/orchestration/:id/abort` | Cleanly abort an active, paused, or auto-healing orchestration session. |

### 20/20 Onboard Orchestration Manager
| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/agent/debrief` | Generate a structured 20/20 debrief (`verdict`, `headline`, `rundownMarkdown`, `stageHighlights`, `issues`, `recommendedFixes`, web sources) using the non-coding Onboard Manager (`gemini-4-neon` default). |
| `POST` | `/api/agent/ask` | Ask the 20/20 Onboard Manager questions with full system/docs/prompt vision, live Google Search + URL Context, executable fix suggestions, and PostgreSQL thread persistence. |

### History, Playbooks & Chat Persistence
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` / `POST` / `DELETE` | `/api/runs`, `/api/runs/:id` | Load, save/import, or delete persisted search runs. |
| `GET` / `POST` / `DELETE` | `/api/playbooks`, `/api/playbooks/:id` | Load, upsert, or delete reusable search playbooks. |
| `GET` / `DELETE` | `/api/chat/history`, `/api/chat/history/:sessionId` | Load or clear persisted chat and onboard agent sessions. |
| `POST` | `/api/chat/send` | Send a multi-turn chat message (optionally grounded and attached to the active run) and persist turns. |

---

## Example Requests

### Stage-1 Legal Discovery (`POST /api/discover/legal`)
```bash
curl -X POST http://localhost:3030/api/discover/legal \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $GROUNDING_LAB_API_KEY" \
  -d '{
    "question": "What are the elements, statutory lineage, defences, and limitation period for misleading or deceptive conduct regarding future matters under s 18 and s 4 of the Australian Consumer Law?",
    "jurisdiction": "Commonwealth (Australia)",
    "searchDepth": "fanout",
    "strictDomains": true
  }'
```

### Run a Standards Benchmark (`POST /api/benchmarks/run`)
```bash
curl -X POST http://localhost:3030/api/benchmarks/run \
  -H "Content-Type: application/json" \
  -d '{
    "suiteId": "auslaw_legal_discovery",
    "caseIds": ["acl_s18_future_matters", "fake_citation_trap_hca999"],
    "searchDepth": "single",
    "strictDomains": true,
    "label": "Flash-Lite Baseline"
  }'
```

### Live Pause → Hot-Patch → Resume (`POST /api/orchestration/*`)
```bash
# 1. Start a monitored orchestration
SESSION_ID=$(curl -s -X POST http://localhost:3030/api/orchestration/search/start \
  -H "Content-Type: application/json" \
  -d '{"config":{"prompt":"Australian Consumer Law s 18 misleading conduct","model":"gemini-3.1-flash-lite","strictDomains":true,"allowedDomains":["legislation.gov.au","accc.gov.au"]}}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).sessionId')

# 2. Pause cleanly at the next safe stage checkpoint
curl -X POST "http://localhost:3030/api/orchestration/${SESSION_ID}/pause"

# 3. Hot-patch while paused (e.g. enforce strictCitations and upgrade Stage 2 auditing model)
curl -X POST "http://localhost:3030/api/orchestration/${SESSION_ID}/patch" \
  -H "Content-Type: application/json" \
  -d '{"configPatch":{"strictCitations":true,"auditingModel":"gemini-4-hydrogen"},"note":"Tighten citations before Stage 2"}'

# 4. Resume (Go!) and poll until completed
curl -X POST "http://localhost:3030/api/orchestration/${SESSION_ID}/resume"
curl "http://localhost:3030/api/orchestration/${SESSION_ID}"
```

### Ask the 20/20 Onboard Agent (`POST /api/agent/ask`)
```bash
curl -X POST http://localhost:3030/api/agent/ask \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-4-hydrogen",
    "enableGoogleSearch": true,
    "message": "Audit my latest run, verify the cited Australian statutes on the web, and suggest the exact config patch to eliminate ungrounded claims."
  }'
```

---

## MCP Integration (`POST /mcp`)

Grounding Lab exposes a **Stateless Streamable HTTP MCP** server at `/mcp` (`GET /mcp` returns `405`, `DELETE /mcp` returns `204`).

### Mounted MCP Tools
1. **`discover_legal_terms`** — Runs the Stage-1 Legal Discovery preset and returns guaranteed legal discovery JSON, `resolvedCitations[]`, and full Stage-2C `discoveries`.
2. **`grounded_search`** — Runs a grounded search with optional `strictDomains`, `requiredDomains`, `excludedDomains`, `depth`, and `responseMode`.
3. **`verify_url`** — Verifies a claim against a public `http://` / `https://` source URL.

### Quick Verification (`tools/list`)
```bash
curl -X POST http://localhost:3030/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-API-Key: $GROUNDING_LAB_API_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

---

## Authentication & Isolation Model

- **Default Local / No-Sign-In Mode (`REQUIRE_AUTH_FOR_HISTORY="false"`)**: Requests without auth headers read/write against the default workspace identity (`GROUNDING_LAB_MACHINE_UID`).
- **Machine-to-Machine (`X-API-Key`)**: When `GROUNDING_LAB_API_KEY` is configured, requests passing a valid `X-API-Key` header authenticate as the machine principal (verified in constant time); invalid keys return `401`.
- **Signed-In Browser Users (`Authorization: Bearer <Firebase ID Token>`)**: Strictly isolated to their Firebase UID. Ownership checks prevent cross-account reads, overwrites, or deletions by ID.
- **Locked-Down Mode (`REQUIRE_AUTH_FOR_HISTORY="true"`)**: Rejects unauthenticated history reads/writes/deletes with `401 Unauthorized`.

---

## Project Structure

```text
.
├── server.ts                        # Express API, MCP routes, Vite middleware & Live WS bridge
├── Dockerfile                       # Production Node 22 container build
├── .env.example                     # Environment variable template
├── src/
│   ├── App.tsx                      # Main workbench shell, live orchestration polling & auto-debriefs
│   ├── components/
│   │   ├── OnboardAgentDrawer.tsx   # Dockable Live Monitor (Pause/Patch/Resume) & 20/20 Agent drawer
│   │   ├── StandardsSuiteView.tsx   # Monitored Standards Benchmark Suite & Run A vs. B comparison UI
│   │   ├── HistorySidebar.tsx       # Search history, JSON import, theme & optional sign-in
│   │   ├── ChatView.tsx             # Full-screen 20/20 Onboard Agent chat with 1-click fixes
│   │   ├── Aglc4LinkedText.tsx      # Inline AGLC4 citation renderer
│   │   └── ...                      # Console, Playbooks, Voice, and Results inspectors
│   ├── server/
│   │   ├── searchEngine.ts          # 5-stage grounding pipeline with live pause/patch checkpoints
│   │   ├── benchmarkSuite.ts        # Stock benchmark suites, 5-stage scorer & per-case checkpoints
│   │   ├── orchestrationMonitor.ts  # Async orchestration session manager (polling, pause, hot-patch, resume)
│   │   ├── onboardAgent.ts          # 20/20 system context assembler, auto-debrief & web-grounded Q&A engine
│   │   ├── mcpServer.ts             # Stateless Streamable HTTP MCP server & URL safety guard
│   │   ├── customApiAdapter.ts      # Optional external / local Custom Legal API adapter
│   │   └── gemini.ts                # Gemini SDK clients (standard & v1beta Deep Research)
│   ├── db/
│   │   ├── index.ts                 # PostgreSQL pool (DATABASE_URL + TCP/Unix socket support)
│   │   ├── schema.ts                # Drizzle ORM schema (6 tables)
│   │   ├── repository.ts            # Parameterized queries with ownership guards
│   │   └── drizzle.config.ts        # Drizzle Kit migration config
│   ├── middleware/
│   │   └── auth.ts                  # X-API-Key, Firebase Auth & workspace principal resolution
│   ├── lib/
│   │   ├── aglc4Resolver.ts         # Server & client Australian legal citation resolver
│   │   ├── toolCompiler.ts          # OpenAPI 3.1 YAML/JSON compiler
│   │   ├── llmDocumentation.ts      # /api/docs/llm Markdown & JSON generator
│   │   └── defaults.ts              # Model lists, presets & config merging
│   └── types/
│       └── search.ts                # Shared TypeScript interfaces
```

---

## Verification Commands

```bash
# Type-check without emitting files
npm run lint

# Build production frontend bundle
npm run build
```
