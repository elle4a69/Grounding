import type {
  CustomApiServerStatus,
  SearchPlaybook,
  SearchRunConfig,
} from '../types/search.ts';

export interface LlmDocSection {
  id: string;
  title: string;
  summary: string;
  markdown: string;
}

export interface LlmDocContext {
  activeConfig?: SearchRunConfig;
  playbooks?: SearchPlaybook[];
  customApiStatus?: CustomApiServerStatus | null;
  appOrigin?: string;
}

export function buildLlmDocSections(ctx: LlmDocContext = {}): LlmDocSection[] {
  const origin = ctx.appOrigin || '<APP_URL>';
  const cfg = ctx.activeConfig;
  const customApiStatus = ctx.customApiStatus;

  const activeConfigBlock = cfg
    ? [
        `- **Tool Name**: \`${cfg.toolName || 'unnamed_tool'}\``,
        `- **Models**: Search=\`${cfg.model}\`, Extraction=\`${cfg.extractionModel || cfg.model}\`, Auditing=\`${cfg.auditingModel || cfg.model}\``,
        `- **Stages**: Extraction=\`${cfg.stages?.structuredExtraction ?? true}\`, Epistemic=\`${cfg.stages?.epistemicAudit ?? true}\`, Terminology=\`${cfg.stages?.terminologyDiscovery ?? true}\`, FollowUps=\`${cfg.stages?.followUpGeneration ?? true}\``,
        `- **Search Depth**: \`${cfg.searchDepth}\` · **Schema Strategy**: \`${cfg.schemaStrategy}\``,
        `- **Built-in Tools**: Google Search=\`${cfg.enableGoogleSearch}\`, URL Context=\`${cfg.enableUrlContext}\`, Strict Citations=\`${cfg.strictCitations}\``,
        `- **Custom API Adapter**: enabled=\`${Boolean(cfg.customApi?.enabled)}\`, mode=\`${cfg.customApi?.executionMode || 'dry-run'}\`, authMode=\`${cfg.customApi?.authMode || 'env'}\`, timeoutMs=\`${cfg.customApi?.timeoutMs ?? 30000}\`, declared tools=\`${cfg.customApi?.tools?.length ?? 0}\``,
        cfg.allowedDomains.length > 0
          ? `- **Allowed Domains**: ${cfg.allowedDomains.map((d) => `\`${d}\``).join(', ')}`
          : '- **Allowed Domains**: none (open web)',
        cfg.blockedDomains.length > 0
          ? `- **Blocked Domains**: ${cfg.blockedDomains.map((d) => `\`${d}\``).join(', ')}`
          : '- **Blocked Domains**: none',
        '',
        '### Active Response Schema',
        '```json',
        JSON.stringify(cfg.responseSchema, null, 2),
        '```',
        ...(cfg.customApi?.tools?.length
          ? [
              '',
              '### Active Custom API Tool Declarations',
              '```json',
              JSON.stringify(
                cfg.customApi.tools.map((t) => ({
                  name: t.name,
                  method: t.method,
                  path: t.path,
                  description: t.description,
                  parameters: t.parameters,
                })),
                null,
                2
              ),
              '```',
            ]
          : []),
      ].join('\n')
    : 'No active console config supplied. Fetch or inspect inside the Console tab for live schema details.';

  const serverAdapterLine = customApiStatus
    ? customApiStatus.configured
      ? `Configured on server (\`${customApiStatus.host}\`, auth header \`${customApiStatus.authHeader}\`, secret loaded: \`${customApiStatus.hasApiKey}\`).`
      : `Not configured on server yet (Dry-Run inspection mode active). Configure \`CUSTOM_LEGAL_API_BASE_URL\` and \`CUSTOM_LEGAL_API_KEY\` in Settings > Secrets to enable live execution.`
    : 'Check `GET /api/custom-api/status` at runtime to verify whether live server-side custom API credentials are configured.';

  return [
    {
      id: 'overview',
      title: '1. System Overview & Architecture',
      summary: 'Purpose, capabilities, and execution pipeline designed for LLM orchestrators.',
      markdown: `## 1. System Overview & Architecture

**Grounding Lab** is a deterministic developer console and machine-callable search harness built to make Gemini grounded web search, URL verification, and private/legal API function calling **repeatable, inspectable, and auditable** for downstream LLM orchestrators.

### Core Capabilities
- **Two-Stage & Native Structured Extraction**: Separates grounded retrieval (preserving full character-level citation spans in \`groundingMetadata\`) from strict \`responseSchema\` JSON extraction, or runs native single-call structured search.
- **3x Parallel Fan-Out Search**: Decomposes an objective into 3 non-redundant legs (\`primary\`, \`authoritative_docs\`, \`adversarial_check\`), executes them in parallel, deduplicates sources, and merges citations.
- **Custom API Tool Adapter (Function Calling)**: Connects Gemini to your private legal or domain REST API via typed \`FunctionDeclaration\` schemas—supporting **Dry-Run** (inspect exact generated Boolean queries & filters without live HTTP traffic) and **Live API** (multi-round refinement loop using server-side secrets).
- **Hybrid Grounding + Custom Tools**: Can run Gemini Function Calling standalone or combined with built-in \`googleSearch\` and \`urlContext\` (\`includeServerSideToolInvocations: true\`).
- **Epistemic & Rubric Auditing**: Every run outputs confidence level, explicit \`coverageGaps\`, inter-source \`conflicts\`, \`dataFreshness\`, rubric compliance checks, newly discovered terminology/references, and machine-actionable \`nextToolCalls\`.
- **URL Context Claim Verification**: Re-reads any cited URL on demand to verify whether a specific claim is \`supported\`, \`partially_supported\`, or \`unverified\` with a verbatim excerpt.
- **Repeatability Benchmarking & Drift Diff**: Fingerprints configurations (\`configFingerprint\`), executes identical runs twice (\`Test 2x\`), and diffs query overlap, source Jaccard similarity, and JSON field drift.
- **Reusable Playbooks & Cloud SQL History**: Persists runs, playbooks, and multi-turn chat sessions per authenticated user.`,
    },
    {
      id: 'api-contract',
      title: '2. HTTP API Endpoints & Contracts',
      summary: 'Exact server routes, request schemas, and machine-callable tool execution payloads.',
      markdown: `## 2. HTTP API Endpoints & Contracts

Base URL: \`${origin}\`

### \`POST /api/tools/execute\` (Primary Machine-Callable LLM Tool Endpoint)
Executes a grounded search tool call with independent search/extraction/auditing models, individually toggleable Stage 2 steps, explicit grounding-failure reporting, and fail-fast error handling. Supports \`responseMode: "compact"\` (default) or \`"full"\` (full debug \`run\`). Partial \`baseConfig\` overrides are safely merged with defaults.

**Request Body:**
\`\`\`json
{
  "responseMode": "compact | full",
  "arguments": {
    "query": "string (required if prompt template not overridden)",
    "model": "gemini-3.1-flash-lite | gemini-4-hydrogen | gemini-4-neon | gemini-4-carbon",
    "extractionModel": "gemini-3.1-flash-lite | gemini-4-hydrogen | gemini-4-neon | gemini-4-carbon",
    "auditingModel": "gemini-3.1-flash-lite | gemini-4-hydrogen | gemini-4-neon | gemini-4-carbon",
    "stages": {
      "structuredExtraction": true,
      "epistemicAudit": true,
      "terminologyDiscovery": false,
      "followUpGeneration": false
    },
    "depth": "single | fanout",
    "recencyWindow": "any | 24h | 7d | 30d | 1y",
    "requiredDomains": ["legislation.gov.au", "hcourt.gov.au"],
    "excludedDomains": ["reddit.com"],
    "strictCitations": true,
    "seedUrls": ["https://example.gov/statute"]
  },
  "baseConfig": { "...optional partial SearchRunConfig override..." }
}
\`\`\`
Any extra scalar keys inside \`arguments\` automatically populate \`{{variable}}\` template slots in \`baseConfig.prompt\`.

### \`POST /api/search/followup\`
Executes a targeted follow-up search linked to a parent run with explicit arguments (\`parentRunId\`, \`query\`, \`depth\`, \`recencyWindow\`, \`targetDomains\`, \`requiredDomains\`, \`model\`, \`extractionModel\`, \`auditingModel\`, \`stages\`, \`baseConfig\`, \`responseMode\`).

### \`POST /api/search/benchmark\`
Benchmarks each processing stage independently, recording actual model used, execution time (\`durationMs\`), prompt/candidate/total tokens, executed queries, retrieved sources, and \`groundingIntegrity\`.

### \`POST /api/search/verify-url\`
Reads a specific source URL using Gemini URL Context to verify a claim verbatim (\`url\`, \`claimText\`, \`contextQuery\`, optional \`model\`).

### \`GET /api/custom-api/status\`
Read-only status check for the server-side custom API adapter (host, basePath, auth scheme, default timeout; never returns secret keys).

### \`GET /api/openapi.yaml\` & \`GET /api/openapi.json\`
Returns the OpenAPI 3.0.3 schema exposing all execution settings, follow-up arguments, benchmark route, and compact/full response modes.

### \`GET /api/docs/llm\`
Returns this operational manual dynamically in \`text/markdown\` (default) or \`application/json\` (\`?format=json\`).`,
    },
    {
      id: 'llm-envelope',
      title: '3. Compact LLM Envelope & Epistemic Schema',
      summary: 'Exact output contract returned to calling agents to minimize context bloat and hallucinations.',
      markdown: `## 3. Compact LLM Envelope & Epistemic Schema

Every run produces a compact \`llmEnvelope\` stripped of raw transport noise (typically saving 75%–90% of context tokens vs. raw Gemini API payloads):

\`\`\`json
{
  "tool": "legal_authority_research",
  "configFingerprint": "a1b2c3d4e5f6",
  "executedAt": "2026-11-27T07:50:00.000Z",
  "model": "gemini-4-hydrogen",
  "searchDepth": "single",
  "strictCitations": true,
  "structuredData": { "...matches user responseSchema..." },
  "epistemic": {
    "confidence": "high | medium | low",
    "confidenceRationale": "Why confidence was assigned",
    "coverageGaps": ["Unverified statutory amendment or missing pinpoint"],
    "conflicts": [
      { "topic": "...", "sourceA": "...", "sourceB": "...", "summary": "..." }
    ],
    "dataFreshness": { "newestDate": "2026-05", "oldestDate": "2012-09", "summary": "..." }
  },
  "verifiedClaims": [
    { "claim": "...", "status": "grounded | url_verified | ungrounded", "sources": [1, 2] }
  ],
  "sources": [
    { "id": 1, "title": "...", "domain": "hcourt.gov.au", "url": "https://...", "filterStatus": "allowed | neutral | blocked" }
  ],
  "newTerminology": [
    { "term": "reverse onus", "definition": "..." }
  ],
  "nextToolCalls": [
    {
      "category": "narrowing | broadening | adversarial | terminology_pivot",
      "gapAddressed": "...",
      "arguments": { "query": "...", "depth": "single", "recencyWindow": "1y", "requiredDomains": [] }
    }
  ]
}
\`\`\`

### Rules for Downstream LLMs Consuming \`llmEnvelope\`
1. **Treat \`epistemic.coverageGaps\` and \`epistemic.conflicts\` as first-class signals**: Never present a claim as settled if \`confidence === "low"\` or a relevant conflict exists.
2. **Respect \`strictCitations\`**: When \`strictCitations: true\`, ungrounded claims are filtered out of \`verifiedClaims\`. Only rely on claims linked to valid \`sources\` IDs or confirmed via \`/api/search/verify-url\`.
3. **Check \`filterStatus\`**: Avoid citing sources marked \`blocked\`; prioritize sources marked \`allowed\`.
4. **Use \`nextToolCalls\` selectively**: Dispatch \`adversarial\` or \`terminology_pivot\` follow-up calls when \`coverageGaps\` is non-empty.`,
    },
    {
      id: 'models-and-modes',
      title: '4. Models, Strategies & Repeatability',
      summary: 'Model selection guidance, Single vs Fan-Out depth, and drift benchmarking.',
      markdown: `## 4. Models, Strategies & Repeatability

### Supported Models
| Model ID | Best For | Notes |
| --- | --- | --- |
| \`gemini-4-hydrogen\` | Default fast grounded search & function calling | Supports \`LOW\`, \`MEDIUM\`, \`HIGH\`, \`XHIGH\` thinking |
| \`gemini-4-neon\` | Complex synthesis, multi-constraint legal reasoning | Paid tier; supports up to \`XHIGH\` thinking |
| \`gemini-4-carbon\` | Deepest analytical verification & conflict auditing | Paid tier; supports \`LOW\`, \`MEDIUM\`, \`HIGH\` |
| \`gemini-3.1-flash-lite\` | Ultra-low-latency simple queries | Minimal latency |
| \`deep-research-preview-04-2026\` | Exhaustive asynchronous multi-step web reports | Paid tier; background polling via Interactions API |

### Execution Strategies
- **Two-Stage (\`schemaStrategy: "two-stage"\`)**: Recommended default. Stage 1 retrieves grounded text with full citation spans; Stage 2A extracts strict JSON matching \`responseSchema\`; Stage 2B performs epistemic & follow-up auditing.
- **Native Single-Call (\`schemaStrategy: "native"\`)**: Applies \`responseSchema\` directly on Stage 1 for lower latency, with fewer sentence-level citation spans.
- **Fan-Out 3x (\`searchDepth: "fanout"\`)**: Best for high-stakes or adversarial questions. Runs 3 parallel grounded legs (primary, authoritative docs, adversarial counter-check) and merges deduplicated citations.

### Repeatability & Drift Testing
- Every configuration generates a deterministic 12-character SHA-256 \`configFingerprint\`.
- Use **Test 2x** (Compare tab) to execute the exact same configuration twice and inspect:
  - Query overlap (Jaccard similarity across executed Google Search queries and Custom API tool calls)
  - Source URL overlap
  - Field-by-field structured JSON drift`,
    },
    {
      id: 'custom-api-legal',
      title: '5. Custom Legal API Adapter & Query Logic',
      summary: 'How Gemini calls private legal APIs, query grammar rules, and crawler/domain constraints.',
      markdown: `## 5. Custom Legal API Adapter & Query Logic

**Current Server Adapter Status**: ${serverAdapterLine}

### How the Function-Calling Loop Works
1. **Tool Declaration**: Each tool configured in \`config.customApi.tools\` (\`name\`, \`method\`, \`path\`, \`description\`, \`parameters\`) is compiled into a Gemini \`FunctionDeclaration\`.
2. **Dry-Run Mode (\`executionMode: "dry-run"\`)**: Runs 1 planning round where Gemini decomposes the issue and emits the exact \`functionCall\` payloads (Boolean queries, statutory sections, jurisdiction codes, citator checks) without sending external HTTP requests. Ideal for auditing query logic and comparing query drift across runs.
3. **Live API Mode (\`executionMode: "live"\`)**: Runs up to \`maxToolRounds\` (1–4). Your server validates relative paths (supporting both \`POST\` JSON bodies and \`GET\` path \`{article_id}\` interpolation + URL query params) against \`CUSTOM_LEGAL_API_BASE_URL\`, attaches the normalized \`CUSTOM_LEGAL_API_KEY\` server-side, executes the HTTP request (30s default timeout, safe JSON parsing up to 120KB+ before field-aware compaction, same-origin enforcement), and returns valid compacted JSON in \`functionResponse\` back to Gemini.
4. **Hybrid Mode**: Leave \`Google Search\` enabled alongside \`Custom API Tools\` to let Gemini call both your private API and public Google Search in the same orchestration loop.

### Engineered Legal Query-Formulation Logic (AusLaw :9025)
To prevent wasted probe calls or 404/400 errors, constrain \`queryGrammarNotes\` with:
1. **Wave 1 Direct Primary Retrieval**: Call \`getLegislationSection\` (using exact fields \`act\`, \`section\`, and \`as_at\` \`YYYY-MM-DD\`) alongside \`searchCaseLaw\` and/or \`getLeadingCasesByStatute\` directly.
2. **Fact-to-Doctrine Translation**: Convert plain-English facts into statutory wording, doctrinal terms of art, and Australian court catchwords.
3. **Wave 2+ Pinpoint Verification & Citator**: Follow up with \`fetchDocumentExcerpt\` (\`url\`, integer \`paragraph\`, \`window\`) or \`getFullCaseJudgment\` (\`GET /cases/jade/{article_id}\`), verify judicial treatment with \`getCitingCases\` (\`GET /citator/citing-cases\`), and validate citations with \`validateLegalCitation\` (\`GET /citations/validate\`).

### Public Legal Web Crawlability Notes (Australian Context)
- **\`austlii.edu.au\`**: Blocks search engine indexing and AI crawlers via \`robots.txt\` on case law and legislation databases. Do **not** rely on \`site:austlii.edu.au\` in Google Search grounding.
- **\`jade.io\`**: Public case titles, neutral citations, and catchwords/summaries are Google-indexed (useful for discovery), but full judgment text and CaseTrace citator tables sit behind client-side rendering and authentication.
- **Open Primary Portals**: Official government and court registries (\`legislation.gov.au\`, \`hcourt.gov.au\`, \`fedcourt.gov.au\`, \`caselaw.nsw.gov.au\`, \`legislation.nsw.gov.au\`, \`legislation.vic.gov.au\`) are far more reliable targets for public web grounding and URL Context verification.
- **Private APIs**: Never pass browser session cookies into Gemini tools; always connect licensed legal APIs via server-side environment secrets.`,
    },
    {
      id: 'orchestration-protocol',
      title: '6. Recommended LLM Orchestration Protocol',
      summary: 'Step-by-step decision loop for an automated agent calling Grounding Lab.',
      markdown: `## 6. Recommended LLM Orchestration Protocol

When an external LLM orchestrator invokes Grounding Lab for high-stakes or legal research, follow this loop:

1. **Select Preset / Tool Contract**: Load the matching Playbook or call \`POST /api/tools/execute\` with explicit \`requiredDomains\`, \`recencyWindow\`, and \`strictCitations: true\`.
2. **Execute Primary Pass**:
   - Use \`customApi.enabled = true\` for private legal database queries (cases, statutes, citator).
   - Use \`searchDepth: "fanout"\` for public web grounding when counter-evidence matters.
3. **Audit \`llmEnvelope.epistemic\`**:
   - If \`confidence === "high"\` and \`coverageGaps.length === 0\` and \`conflicts.length === 0\`, proceed to synthesis.
   - Otherwise, execute targeted follow-ups from \`llmEnvelope.nextToolCalls\` (prioritizing \`adversarial\` and \`terminology_pivot\` categories) via \`POST /api/search/followup\`.
4. **Verify Critical Citations**:
   - For every decisive statutory quote or holding sourced from the public web, call \`POST /api/search/verify-url\` and confirm \`status === "supported"\` and review the verbatim \`excerpt\`.
   - For private API results, confirm paragraph-level text was returned directly in \`customToolCalls[].responsePreview\`.
5. **Output with Provenance & Caveats**:
   - Cite only verified sources returned by tool responses.
   - Explicitly surface remaining \`coverageGaps\`, \`conflicts\`, and \`dataFreshness\` boundaries for human legal review.`,
    },
    {
      id: 'active-snapshot',
      title: '7. Live Console Configuration Snapshot',
      summary: 'Current active schema, model, and declared custom API tools in this workspace.',
      markdown: `## 7. Live Console Configuration Snapshot

${activeConfigBlock}`,
    },
  ];
}

export function buildLlmDocumentationMarkdown(ctx: LlmDocContext = {}): string {
  const sections = buildLlmDocSections(ctx);
  const header = [
    '# Grounding Lab — Comprehensive LLM Operational Manual',
    '',
    '> Machine-readable system reference for LLM orchestrators, tool-calling agents, and legal research workflows.',
    `> Generated: ${new Date().toISOString()}`,
    '',
    '---',
    '',
  ].join('\n');

  return header + sections.map((s) => s.markdown).join('\n\n---\n\n');
}

export function buildLlmDocumentationJson(ctx: LlmDocContext = {}) {
  const sections = buildLlmDocSections(ctx);
  return {
    name: 'Grounding Lab',
    documentType: 'llm_operational_manual',
    generatedAt: new Date().toISOString(),
    customApiServerStatus: ctx.customApiStatus ?? null,
    endpoints: [
      { method: 'GET', path: '/api/docs/llm', description: 'Retrieve this manual as Markdown or JSON (?format=json)' },
      { method: 'POST', path: '/api/tools/execute', description: 'Primary machine-callable LLM search tool endpoint returning CompactLlmEnvelope' },
      { method: 'POST', path: '/api/search/run', description: 'Execute grounded search, 3x fan-out, or custom API function-calling loop' },
      { method: 'POST', path: '/api/search/followup', description: 'Execute a recommended follow-up search linked to parentRunId' },
      { method: 'POST', path: '/api/search/verify-url', description: 'Verify a specific claim against a source URL via Gemini URL Context' },
      { method: 'POST', path: '/api/research/start', description: 'Launch async Deep Research multi-step background agent' },
      { method: 'GET', path: '/api/research/:id', description: 'Poll Deep Research progress and retrieve final structured run' },
      { method: 'GET', path: '/api/custom-api/status', description: 'Read-only status of server-side custom legal API credentials' },
      { method: 'GET', path: '/api/playbooks', description: 'List saved reusable search playbooks (authenticated)' },
      { method: 'POST', path: '/api/playbooks', description: 'Create or update a reusable search playbook (authenticated)' },
    ],
    sections: sections.map((s) => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      markdown: s.markdown,
    })),
    fullMarkdown: buildLlmDocumentationMarkdown(ctx),
  };
}
