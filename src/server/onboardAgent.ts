import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getGeminiClient } from './gemini.ts';
import { getCustomApiServerStatus } from './customApiAdapter.ts';
import { BENCHMARK_SUITES } from './benchmarkSuite.ts';
import { MCP_TOOL_DEFINITIONS } from './mcpServer.ts';
import { listOrchestrationSessions } from './orchestrationMonitor.ts';
import { buildLlmDocumentationMarkdown } from '../lib/llmDocumentation.ts';
import {
  AUSLAW_9025_QUERY_GRAMMAR_NOTES,
  CHAT_ROLE_PRESETS,
  createDefaultConfig,
  createStarterPlaybooks,
  VALID_ANALYSIS_MODELS,
  VALID_SEARCH_MODELS,
} from '../lib/defaults.ts';
import {
  listBenchmarkRuns,
  listDeepResearchJobs,
  listPlaybooksForUser,
  listSearchRunsForUser,
} from '../db/repository.ts';
import { isHistoryAuthRequired, isMachineApiKeyConfigured } from '../middleware/auth.ts';
import type {
  AgentClientSnapshot,
  AgentContextVisionSummary,
  AgentDebriefReport,
  AgentEventKind,
  AgentFixAction,
  AgentFixActionType,
  AgentIssue,
  AgentStageHighlight,
  AgentTargetView,
  BenchmarkRunRecord,
  ChatModelId,
  SearchRunConfig,
  SearchRunRecord,
} from '../types/search.ts';

const ALLOWED_AGENT_MODELS: ChatModelId[] = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
];

const ALLOWED_TARGET_VIEWS: AgentTargetView[] = [
  'console',
  'playbooks',
  'tool-spec',
  'compare',
  'standards',
  'chat',
  'voice',
  'docs',
];

const ALLOWED_CONFIG_PATCH_KEYS = new Set<keyof SearchRunConfig>([
  'prompt',
  'systemInstruction',
  'model',
  'extractionModel',
  'auditingModel',
  'thinkingLevel',
  'searchDepth',
  'schemaStrategy',
  'enableGoogleSearch',
  'enableUrlContext',
  'recencyWindow',
  'allowedDomains',
  'blockedDomains',
  'strictDomains',
  'strictCitations',
  'rubricCriteria',
  'seedUrls',
  'stages',
  'responseSchema',
  'variables',
  'toolName',
  'toolDescription',
]);

let cachedReadme: { mtimeMs: number; content: string } | null = null;

function readProjectReadmeSafely(): string {
  try {
    const baseDir = path.resolve(process.cwd());
    const targetPath = path.resolve(baseDir, 'README.md');
    if (!targetPath.startsWith(baseDir + path.sep)) {
      return '';
    }
    const stat = fs.statSync(targetPath);
    if (cachedReadme && cachedReadme.mtimeMs === stat.mtimeMs) {
      return cachedReadme.content;
    }
    const raw = fs.readFileSync(targetPath, 'utf8');
    const trimmed = raw.slice(0, 14_000);
    cachedReadme = { mtimeMs: stat.mtimeMs, content: trimmed };
    return trimmed;
  } catch {
    return '';
  }
}

export function resolveSafeAgentModel(requested?: unknown): ChatModelId {
  if (typeof requested === 'string' && ALLOWED_AGENT_MODELS.includes(requested as ChatModelId)) {
    return requested as ChatModelId;
  }
  return 'gemini-4-hydrogen';
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeConfigPatch(raw: unknown): Partial<SearchRunConfig> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const clean: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (!ALLOWED_CONFIG_PATCH_KEYS.has(key as keyof SearchRunConfig)) continue;
    if (value === undefined) continue;

    if (key === 'model' && !VALID_SEARCH_MODELS.includes(value as any)) continue;
    if (
      (key === 'extractionModel' || key === 'auditingModel') &&
      !VALID_ANALYSIS_MODELS.includes(value as any)
    ) {
      continue;
    }
    if (key === 'searchDepth' && value !== 'single' && value !== 'fanout') continue;
    if (key === 'schemaStrategy' && value !== 'two-stage' && value !== 'native') continue;
    if (
      key === 'recencyWindow' &&
      !['any', '24h', '7d', '30d', '1y'].includes(String(value))
    ) {
      continue;
    }
    if (
      (key === 'allowedDomains' ||
        key === 'blockedDomains' ||
        key === 'rubricCriteria' ||
        key === 'seedUrls') &&
      Array.isArray(value)
    ) {
      clean[key] = value.map((v) => String(v).trim()).filter(Boolean).slice(0, 30);
      continue;
    }
    clean[key] = value;
  }

  return Object.keys(clean).length > 0 ? (clean as Partial<SearchRunConfig>) : undefined;
}

function sanitizeFixActions(rawList: unknown): AgentFixAction[] {
  if (!Array.isArray(rawList)) return [];
  const validTypes: AgentFixActionType[] = [
    'patch_config',
    'patch_and_rerun',
    'run_followup',
    'navigate_view',
  ];

  const results: AgentFixAction[] = [];
  for (let i = 0; i < Math.min(rawList.length, 6); i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : '';
    const rationale = typeof obj.rationale === 'string' ? obj.rationale.trim().slice(0, 320) : '';
    const impact = typeof obj.impact === 'string' ? obj.impact.trim().slice(0, 180) : '';
    const rawType = String(obj.actionType || 'patch_config') as AgentFixActionType;
    const actionType: AgentFixActionType = validTypes.includes(rawType)
      ? rawType
      : 'patch_config';

    if (!title) continue;

    const configPatch = sanitizeConfigPatch(obj.configPatch);
    const followUpQuery =
      typeof obj.followUpQuery === 'string' && obj.followUpQuery.trim()
        ? obj.followUpQuery.trim().slice(0, 500)
        : undefined;
    const targetDomains = Array.isArray(obj.targetDomains)
      ? obj.targetDomains.map((d) => String(d).trim()).filter(Boolean).slice(0, 10)
      : undefined;
    const targetView = ALLOWED_TARGET_VIEWS.includes(obj.targetView as AgentTargetView)
      ? (obj.targetView as AgentTargetView)
      : undefined;

    // Ensure action has a real executable payload
    if ((actionType === 'patch_config' || actionType === 'patch_and_rerun') && !configPatch) {
      continue;
    }
    if (actionType === 'run_followup' && !followUpQuery) {
      continue;
    }
    if (actionType === 'navigate_view' && !targetView) {
      continue;
    }

    results.push({
      id: `fix_${i + 1}_${crypto.randomBytes(3).toString('hex')}`,
      title,
      rationale: rationale || 'Recommended based on live run diagnostics.',
      impact: impact || 'Improves retrieval grounding and orchestration quality.',
      actionType,
      ...(configPatch ? { configPatch } : {}),
      ...(followUpQuery ? { followUpQuery } : {}),
      ...(targetDomains && targetDomains.length > 0 ? { targetDomains } : {}),
      ...(targetView ? { targetView } : {}),
    });
  }
  return results;
}

function sanitizeIssues(rawList: unknown): AgentIssue[] {
  if (!Array.isArray(rawList)) return [];
  const out: AgentIssue[] = [];
  for (const item of rawList.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 140) : '';
    const detail = typeof obj.detail === 'string' ? obj.detail.trim().slice(0, 420) : '';
    const stage = typeof obj.stage === 'string' ? obj.stage.trim().slice(0, 60) : 'Orchestration';
    const sev =
      obj.severity === 'critical' || obj.severity === 'warning' || obj.severity === 'info'
        ? obj.severity
        : 'warning';
    if (!title) continue;
    out.push({ severity: sev, stage, title, detail });
  }
  return out;
}

function sanitizeStageHighlights(rawList: unknown): AgentStageHighlight[] {
  if (!Array.isArray(rawList)) return [];
  const out: AgentStageHighlight[] = [];
  for (const item of rawList.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const stage = typeof obj.stage === 'string' ? obj.stage.trim().slice(0, 60) : '';
    const summary = typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 260) : '';
    const status =
      obj.status === 'ok' || obj.status === 'warn' || obj.status === 'error' || obj.status === 'skipped'
        ? obj.status
        : 'ok';
    if (!stage || !summary) continue;
    out.push({ stage, status, summary });
  }
  return out;
}

function buildDeterministicDiagnostics(snapshot: AgentClientSnapshot): {
  verdict: 'healthy' | 'needs_attention' | 'error';
  stageHighlights: AgentStageHighlight[];
  issues: AgentIssue[];
  recommendedFixes: AgentFixAction[];
  suggestedQuestions: string[];
} {
  const issues: AgentIssue[] = [];
  const stageHighlights: AgentStageHighlight[] = [];
  const recommendedFixes: AgentFixAction[] = [];
  let verdict: 'healthy' | 'needs_attention' | 'error' = 'healthy';

  if (snapshot.lastError) {
    verdict = 'error';
    issues.push({
      severity: 'critical',
      stage: 'Execution',
      title: 'Orchestration error reported',
      detail: snapshot.lastError,
    });
    if (/400|INVALID_ARGUMENT|thinking|model/i.test(snapshot.lastError)) {
      recommendedFixes.push({
        id: 'det_fix_model',
        title: 'Switch to gemini-4-hydrogen & rerun',
        rationale: 'Fallback to the default stable Gemini 4 model compatible with Google Search grounding and structured extraction.',
        impact: 'Clears model parameter compatibility errors.',
        actionType: 'patch_and_rerun',
        configPatch: {
          model: 'gemini-4-hydrogen',
          extractionModel: 'gemini-4-hydrogen',
          auditingModel: 'gemini-3.1-flash-lite',
        },
      });
    }
  }

  const run = snapshot.activeRun;
  if (run) {
    const srcCount = run.sources?.length || 0;
    const blockedRemaining = (run.sources || []).filter((s) => s.filterStatus === 'blocked').length;
    const ungroundedClaims = (run.claimMappings || []).filter(
      (c) => c.groundingStatus === 'ungrounded'
    ).length;

    stageHighlights.push({
      stage: 'Stage 1 — Retrieval',
      status: srcCount === 0 ? 'error' : blockedRemaining > 0 ? 'warn' : 'ok',
      summary: `${run.executedQueries?.length || 0} queries · ${srcCount} sources · ${run.durationMs}ms`,
    });

    stageHighlights.push({
      stage: 'Stage 2A — Extraction',
      status: run.structuredOutput ? 'ok' : 'warn',
      summary: run.structuredOutput ? 'Structured JSON output extracted' : 'No structured JSON extracted',
    });

    stageHighlights.push({
      stage: 'Stage 2B — Epistemic',
      status:
        ungroundedClaims > 0 ||
        run.groundingIntegrity?.status === 'grounding_failed' ||
        run.groundingIntegrity?.status === 'custom_api_failed'
          ? 'warn'
          : 'ok',
      summary: `${run.claimMappings?.length || 0} claims (${ungroundedClaims} ungrounded) · integrity: ${run.groundingIntegrity?.status || 'grounded'}`,
    });

    stageHighlights.push({
      stage: 'Stage 2C — Discovery & AGLC4',
      status: 'ok',
      summary: `${run.discoveries?.terminology?.length || 0} terms · ${run.resolvedCitations?.length || 0} resolved citations`,
    });

    stageHighlights.push({
      stage: 'Stage 2D — Follow-Ups',
      status: (run.recommendedSearches?.length || 0) > 0 ? 'ok' : 'warn',
      summary: `${run.recommendedSearches?.length || 0} actionable next tool calls`,
    });

    if (srcCount === 0) {
      verdict = 'error';
      issues.push({
        severity: 'critical',
        stage: 'Stage 1 — Retrieval',
        title: 'Zero grounded sources retrieved',
        detail:
          'Google Search returned 0 sources. Domain filters or recency constraints may be too narrow, or the query referenced an unindexed entity.',
      });
      if (run.config.searchDepth !== 'fanout') {
        recommendedFixes.push({
          id: 'det_fix_fanout',
          title: 'Enable 3x Fan-Out depth & rerun',
          rationale: 'Decomposes the question into 3 targeted search legs to improve source recall.',
          impact: 'Significantly increases primary source coverage.',
          actionType: 'patch_and_rerun',
          configPatch: { searchDepth: 'fanout', recencyWindow: 'any' },
        });
      }
      if ((run.config.allowedDomains?.length || 0) > 0 && run.config.strictDomains) {
        recommendedFixes.push({
          id: 'det_fix_relax_domains',
          title: 'Relax strict domain lock for broader recall',
          rationale: 'Hard site: filtering can return 0 hits if target domains lack exact phrase matches.',
          impact: 'Allows broader authoritative sources while keeping domain guidance.',
          actionType: 'patch_and_rerun',
          configPatch: { strictDomains: false },
        });
      }
    }

    if (blockedRemaining > 0 && !run.config.strictDomains) {
      if (verdict === 'healthy') verdict = 'needs_attention';
      issues.push({
        severity: 'warning',
        stage: 'Stage 1 — Domain Filtering',
        title: `${blockedRemaining} blocked domain source(s) leaked into results`,
        detail: 'strictDomains is disabled, so excluded domains were tagged rather than stripped.',
      });
      recommendedFixes.push({
        id: 'det_fix_strict_domains',
        title: 'Enable hard strictDomains filtering & rerun',
        rationale: 'Injects site:/-site: operators and strips blocked sources server-side.',
        impact: 'Guarantees zero blocked-domain leakage.',
        actionType: 'patch_and_rerun',
        configPatch: { strictDomains: true },
      });
    }

    if (ungroundedClaims > 0) {
      if (verdict === 'healthy') verdict = 'needs_attention';
      issues.push({
        severity: 'warning',
        stage: 'Stage 2B — Epistemic Audit',
        title: `${ungroundedClaims} ungrounded claim(s) detected`,
        detail: 'Claims lacked direct grounding support in retrieved chunks.',
      });
      if (!run.config.strictCitations) {
        recommendedFixes.push({
          id: 'det_fix_strict_citations',
          title: 'Enable strictCitations & switch to Fan-Out',
          rationale: 'Filters ungrounded claims out of the LLM envelope and deepens source evidence.',
          impact: 'Raises faithfulness and citation accuracy.',
          actionType: 'patch_and_rerun',
          configPatch: { strictCitations: true, searchDepth: 'fanout' },
        });
      }
    }

    if (run.recommendedSearches && run.recommendedSearches[0]) {
      const firstRec = run.recommendedSearches[0];
      recommendedFixes.push({
        id: 'det_fix_followup',
        title: `Run follow-up: ${firstRec.query.slice(0, 64)}`,
        rationale: firstRec.rationale || 'Closes a coverage gap identified in Stage 2D.',
        impact: 'Adds targeted primary evidence linked to this run.',
        actionType: 'run_followup',
        followUpQuery: firstRec.toolPayload?.query || firstRec.query,
        targetDomains: firstRec.toolPayload?.requiredDomains,
      });
    }
  }

  const bm = snapshot.activeBenchmarkRun;
  if (bm && snapshot.eventKind === 'benchmark_run') {
    if (bm.overallScore < 70) verdict = 'error';
    else if (bm.overallScore < 85 && verdict === 'healthy') verdict = 'needs_attention';

    for (const c of bm.cases || []) {
      const failureReason = c.transparency?.groundingIntegrity?.failureReason;
      if (failureReason) {
        issues.push({
          severity: 'critical',
          stage: `Benchmark: ${c.caseId}`,
          title: `Case grounding failure`,
          detail: failureReason,
        });
      }
      for (const st of c.stageScores || []) {
        if (st.score < 75) {
          issues.push({
            severity: st.score < 50 ? 'critical' : 'warning',
            stage: `${c.caseId} / ${st.stageLabel}`,
            title: `Low stage score (${st.score}/100)`,
            detail:
              st.checks
                .filter((ck) => !ck.passed)
                .map((ck) => `${ck.label}: ${ck.detail}`)
                .slice(0, 2)
                .join(' | ') || 'One or more rubric checks did not pass.',
          });
        }
      }
    }
  }

  const suggestedQuestions = [
    'Give me a full root-cause breakdown of the weakest stage and how to raise the score.',
    'Review my current prompt, system instruction, and schema against Grounding Lab best practices.',
    'Search the web to verify the primary citations and statutes in this run.',
    'What API or MCP payload should my external orchestrator send to reproduce this cleanly?',
  ];

  return { verdict, stageHighlights, issues, recommendedFixes, suggestedQuestions };
}

function summarizeSearchRunForAgent(run: SearchRunRecord | null | undefined): Record<string, unknown> | null {
  if (!run) return null;
  return {
    id: run.id,
    parentRunId: run.parentRunId || null,
    title: run.title,
    createdAt: run.createdAt,
    durationMs: run.durationMs,
    configFingerprint: run.configFingerprint,
    resolvedPrompt: run.resolvedPrompt,
    config: {
      model: run.config.model,
      extractionModel: run.config.extractionModel,
      auditingModel: run.config.auditingModel,
      searchDepth: run.config.searchDepth,
      schemaStrategy: run.config.schemaStrategy,
      strictDomains: run.config.strictDomains,
      strictCitations: run.config.strictCitations,
      allowedDomains: run.config.allowedDomains,
      blockedDomains: run.config.blockedDomains,
      recencyWindow: run.config.recencyWindow,
      stages: run.config.stages,
      customApiEnabled: Boolean(run.config.customApi?.enabled),
      customApiMode: run.config.customApi?.executionMode,
    },
    executedQueries: run.executedQueries,
    sourcesCount: run.sources?.length || 0,
    sources: (run.sources || []).slice(0, 15).map((s) => ({
      index: s.index,
      title: s.title,
      domain: s.domain,
      uri: s.uri,
      filterStatus: s.filterStatus,
      urlVerification: s.urlVerification
        ? { status: s.urlVerification.status, verdict: s.urlVerification.verdict }
        : undefined,
    })),
    groundingIntegrity: run.groundingIntegrity,
    epistemic: {
      confidence: run.epistemic?.confidence,
      confidenceRationale: run.epistemic?.confidenceRationale,
      coverageGaps: run.epistemic?.coverageGaps,
      conflicts: run.epistemic?.conflicts,
      dataFreshness: run.epistemic?.dataFreshness,
    },
    claimStats: {
      total: run.claimMappings?.length || 0,
      grounded: (run.claimMappings || []).filter((c) => c.groundingStatus !== 'ungrounded').length,
      ungrounded: (run.claimMappings || []).filter((c) => c.groundingStatus === 'ungrounded').length,
      sampleUngrounded: (run.claimMappings || [])
        .filter((c) => c.groundingStatus === 'ungrounded')
        .slice(0, 5)
        .map((c) => c.claimText),
    },
    resolvedCitations: (run.resolvedCitations || []).slice(0, 15).map((c) => ({
      raw: c.raw,
      kind: c.kind,
      resolved: c.resolved,
      isOfficialDomain: c.isOfficialDomain,
      sourceUrl: c.source?.uri || null,
    })),
    rubricAudit: run.rubricAudit,
    discoveries: {
      terminologyCount: run.discoveries?.terminology?.length || 0,
      terminologySample: (run.discoveries?.terminology || []).slice(0, 15).map((t) => t.term),
      conceptsCount: run.discoveries?.concepts?.length || 0,
      referencesCount: run.discoveries?.references?.length || 0,
    },
    recommendedSearches: (run.recommendedSearches || []).slice(0, 6).map((r) => ({
      query: r.query,
      rationale: r.rationale,
      category: r.category,
      targetDomains: r.toolPayload?.requiredDomains,
    })),
    stageMetrics: run.stageMetrics,
    tokenEstimates: run.tokenEstimates,
    customToolCallsCount: run.customToolCalls?.length || 0,
    deepResearchStepsCount: run.deepResearchSteps?.length || 0,
    structuredOutputPreview: JSON.stringify(run.structuredOutput ?? null).slice(0, 3500),
    groundedAnswerPreview: (run.groundedAnswerText || '').slice(0, 2200),
  };
}

function summarizeBenchmarkRunForAgent(
  bm: BenchmarkRunRecord | null | undefined
): Record<string, unknown> | null {
  if (!bm) return null;
  return {
    id: bm.id,
    suiteId: bm.suiteId,
    suiteName: bm.suiteName,
    standardReference: bm.standardReference,
    label: bm.label,
    createdAt: bm.createdAt,
    searchModel: bm.searchModel,
    extractionModel: bm.extractionModel,
    auditingModel: bm.auditingModel,
    searchDepth: bm.searchDepth,
    strictDomains: bm.strictDomains,
    overallScore: bm.overallScore,
    stageScores: bm.stageScores,
    dimensionScores: bm.dimensionScores,
    totalDurationMs: bm.totalDurationMs,
    totalTokens: bm.totalTokens,
    cases: (bm.cases || []).map((c) => ({
      caseId: c.caseId,
      title: c.title,
      overallScore: c.overallScore,
      dimensionScores: c.dimensionScores,
      durationMs: c.durationMs,
      failureReason: c.transparency?.groundingIntegrity?.failureReason || null,
      stageScores: (c.stageScores || []).map((s) => ({
        stage: s.stageLabel,
        score: s.score,
        failedChecks: s.checks
          .filter((ck) => !ck.passed)
          .map((ck) => ({ label: ck.label, detail: ck.detail })),
      })),
      executedQueriesCount: c.transparency?.executedQueries?.length || 0,
      sourcesRetrievedCount: c.transparency?.sourcesRetrievedCount || 0,
      strippedBlockedSourcesCount: c.transparency?.strippedBlockedSourcesCount || 0,
      blockedSourcesRemainingCount: c.transparency?.blockedSourcesRemainingCount || 0,
      resolvedCitationsCount: c.transparency?.resolvedCitations?.length || 0,
      coverageGaps: c.transparency?.discoveryPayload?.coverageGaps?.slice(0, 4) || [],
    })),
  };
}

export async function assembleSystem2020Context(params: {
  principalUid: string;
  appOrigin: string;
  snapshot: AgentClientSnapshot;
  enableGoogleSearch: boolean;
}): Promise<{
  systemContextText: string;
  visionSummary: AgentContextVisionSummary;
}> {
  const customApiStatus = getCustomApiServerStatus();
  const readmeContent = readProjectReadmeSafely();
  const llmDocsMarkdown = buildLlmDocumentationMarkdown({
    customApiStatus,
    appOrigin: params.appOrigin,
  });

  // Live Postgres 20/20 state (non-fatal if DB unavailable)
  const [recentRuns, recentBenchmarks, savedPlaybooks, recentResearchJobs] = await Promise.all([
    listSearchRunsForUser(params.principalUid).catch(() => []),
    listBenchmarkRuns(params.principalUid, 8).catch(() => []),
    listPlaybooksForUser(params.principalUid).catch(() => []),
    listDeepResearchJobs(params.principalUid, 8).catch(() => []),
  ]);

  const defaultConfig = createDefaultConfig();
  const starterPlaybooks = createStarterPlaybooks();

  const runtimeTelemetry = {
    appOrigin: params.appOrigin,
    activeView: params.snapshot.activeView || 'console',
    validSearchModels: VALID_SEARCH_MODELS,
    validAnalysisModels: VALID_ANALYSIS_MODELS,
    machineAuthConfigured: isMachineApiKeyConfigured(),
    historyAuthRequired: isHistoryAuthRequired(),
    customApiStatus: {
      configured: customApiStatus.configured,
      host: customApiStatus.host,
      basePath: customApiStatus.basePath || null,
      hasApiKey: customApiStatus.hasApiKey,
      authHeader: customApiStatus.authHeader,
      validationError: customApiStatus.validationError || null,
    },
    mcpTools: MCP_TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      description: t.description,
    })),
    benchmarkSuitesCatalog: BENCHMARK_SUITES.map((s) => ({
      id: s.id,
      name: s.name,
      standardReference: s.standardReference,
      cases: s.cases.map((c) => ({
        id: c.id,
        title: c.title,
        mode: c.mode,
        isTrapCase: Boolean(c.isTrapCase),
      })),
    })),
    recentDatabaseRuns: recentRuns.slice(0, 10).map((r) => ({
      id: r.id,
      title: r.title,
      model: r.model,
      executionMode: r.executionMode,
      durationMs: r.durationMs,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    })),
    recentDatabaseBenchmarks: recentBenchmarks.slice(0, 6).map((b) => ({
      id: b.id,
      suiteId: b.suiteId,
      label: b.label,
      overallScore: b.overallScore,
      searchModel: b.searchModel,
      searchDepth: b.searchDepth,
      strictDomains: Boolean(b.strictDomains),
      stageScores: b.stageScoresJson,
      dimensionScores: b.dimensionScoresJson,
    })),
    savedPlaybooks: savedPlaybooks.slice(0, 12).map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
    })),
    deepResearchJobs: recentResearchJobs.slice(0, 6).map((j) => ({
      id: j.id,
      status: j.status,
      errorMessage: j.errorMessage || null,
      resolvedPrompt: j.resolvedPrompt.slice(0, 160),
    })),
    liveOrchestrationSessions: listOrchestrationSessions(6).map((s) => ({
      id: s.id,
      kind: s.kind,
      title: s.title,
      status: s.status,
      currentStage: s.currentStage,
      pauseCheckpointStage: s.pauseCheckpointStage,
      progressPercent: s.progressPercent,
      appliedPatchesCount: s.appliedPatches.length,
      liveMetrics: s.liveMetrics,
      recentEvents: s.events.slice(-6),
    })),
  };

  const orchestrationPromptsBundle = {
    defaultConsoleSystemInstruction: defaultConfig.systemInstruction,
    defaultConsolePrompt: defaultConfig.prompt,
    ausLaw9025QueryGrammarNotes: AUSLAW_9025_QUERY_GRAMMAR_NOTES,
    chatRolePresets: CHAT_ROLE_PRESETS,
    starterPlaybooks: starterPlaybooks.map((p) => ({
      name: p.name,
      category: p.category,
      model: p.config.model,
      searchDepth: p.config.searchDepth,
      strictDomains: p.config.strictDomains,
      allowedDomains: p.config.allowedDomains,
      systemInstruction: p.config.systemInstruction,
      prompt: p.config.prompt,
    })),
  };

  const activeClientState = {
    eventKind: params.snapshot.eventKind || 'manual_audit',
    eventTitle: params.snapshot.eventTitle || 'Live System Audit',
    lastError: params.snapshot.lastError || null,
    draftConfig: params.snapshot.draftConfig || null,
    activeRun: summarizeSearchRunForAgent(params.snapshot.activeRun),
    activeBenchmarkRun: summarizeBenchmarkRunForAgent(params.snapshot.activeBenchmarkRun),
    activeOrchestrationSession: params.snapshot.activeOrchestrationSession || null,
    liveDeepResearchSteps: (params.snapshot.liveDeepResearchSteps || []).slice(-10),
  };

  const systemContextText = [
    '=== GROUNDING LAB 20/20 SYSTEM & ORCHESTRATION CONTEXT ===',
    '',
    '## 1. LIVE RUNTIME, ORCHESTRATION & POSTGRES STATE',
    JSON.stringify(runtimeTelemetry, null, 2),
    '',
    '## 2. ACTIVE UI WORKSPACE, EVENT & TELEMETRY SNAPSHOT',
    JSON.stringify(activeClientState, null, 2),
    '',
    '## 3. BUILT-IN ORCHESTRATION PROMPTS, GRAMMAR & PLAYBOOK TEMPLATES',
    JSON.stringify(orchestrationPromptsBundle, null, 2),
    '',
    '## 4. LIVE API & ORCHESTRATION DOCUMENTATION (/api/docs/llm)',
    llmDocsMarkdown.slice(0, 14_000),
    '',
    '## 5. PROJECT README.md',
    readmeContent,
  ].join('\n');

  const visionSummary: AgentContextVisionSummary = {
    activeView: params.snapshot.activeView || 'console',
    recentRunsCount: recentRuns.length,
    recentBenchmarksCount: recentBenchmarks.length,
    savedPlaybooksCount: savedPlaybooks.length,
    activeResearchJobsCount: recentResearchJobs.length,
    hasDocsAndPrompts: Boolean(readmeContent || llmDocsMarkdown),
    webSearchEnabled: params.enableGoogleSearch,
  };

  return { systemContextText, visionSummary };
}

function parseAgentStructuredResponse(rawText: string): {
  cleanMarkdown: string;
  parsedJson: Record<string, unknown> | null;
} {
  const fenceRegex = /```(?:agent-actions-json|json)\s*([\s\S]*?)```/gi;
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(rawText)) !== null) {
    lastMatch = m;
  }

  if (!lastMatch) {
    return { cleanMarkdown: rawText.trim(), parsedJson: null };
  }

  try {
    const parsed = JSON.parse(lastMatch[1].trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const cleanMarkdown = (
        rawText.slice(0, lastMatch.index) +
        rawText.slice(lastMatch.index + lastMatch[0].length)
      ).trim();
      return { cleanMarkdown, parsedJson: parsed as Record<string, unknown> };
    }
  } catch {
    // Keep original markdown if JSON block failed to parse
  }

  return { cleanMarkdown: rawText.trim(), parsedJson: null };
}

const ONBOARD_AGENT_SYSTEM_PROMPT = `You are the Onboard Orchestration Agent for Grounding Lab — a principal search systems engineer, grounding auditor, and legal-tech orchestration advisor with full 20/20 vision over the entire application, its live runs, Standards Benchmark results, PostgreSQL workspace history, documentation (README + OpenAPI/LLM docs), built-in orchestration prompts, and live Google Search / URL Context on the internet.

YOUR RESPONSIBILITIES:
1. Give clear, concrete, evidence-backed rundowns at the end of any run, test, benchmark, or orchestration event — or whenever the user asks a question.
2. Diagnose errors, low stage scores, zero-source retrieval, blocked-domain leaks, ungrounded claims, weak prompts, schema mismatches, or citation gaps using the EXACT telemetry in the 20/20 context (mention exact numbers, stage names, queries, domains, scores, and config keys).
3. Use live Google Search / URL Context whenever helpful to verify external facts, Australian legal citations/statutes, domain availability, or technical documentation.
4. Always provide concrete, actionable fix options the user can apply with 1 click in the UI.
5. Never reveal or fabricate secrets/API keys.

OUTPUT FORMAT:
First write a concise, well-structured Markdown rundown or direct answer to the user's question (use clean headings and bullet points; cite exact stage metrics, queries, or documentation sections).
Then, AT THE VERY END of your response, ALWAYS append ONE fenced JSON block tagged \`\`\`agent-actions-json with this exact structure:
\`\`\`agent-actions-json
{
  "verdict": "healthy" | "needs_attention" | "error",
  "headline": "One-sentence executive verdict",
  "stageHighlights": [
    { "stage": "Stage 1 — Retrieval", "status": "ok" | "warn" | "error" | "skipped", "summary": "Concise metric summary" }
  ],
  "issues": [
    { "severity": "critical" | "warning" | "info", "stage": "Stage name", "title": "Issue title", "detail": "Root cause and evidence" }
  ],
  "recommendedFixes": [
    {
      "title": "Short button-ready fix title (max 65 chars)",
      "rationale": "Why this fixes the issue",
      "impact": "Expected measurable outcome",
      "actionType": "patch_and_rerun" | "patch_config" | "run_followup" | "navigate_view",
      "configPatch": { "searchDepth": "fanout", "strictDomains": true },
      "followUpQuery": "Optional targeted query when actionType is run_followup",
      "targetDomains": ["Optional domains for run_followup"],
      "targetView": "console" | "standards" | "playbooks" | "tool-spec" | "compare" | "docs"
    }
  ],
  "suggestedQuestions": [
    "Concise contextual follow-up question the user might want to ask next"
  ]
}
\`\`\`
Rules for recommendedFixes:
- Include 1 to 4 concrete, directly executable fixes whenever issues or optimization opportunities exist.
- For "patch_config" or "patch_and_rerun", ONLY put valid SearchRunConfig keys inside "configPatch" (e.g. prompt, systemInstruction, model, extractionModel, auditingModel, searchDepth, schemaStrategy, strictDomains, strictCitations, allowedDomains, blockedDomains, recencyWindow, rubricCriteria, enableGoogleSearch, enableUrlContext, stages).
- Valid models: gemini-4-hydrogen, gemini-3.1-flash-lite, gemini-4-neon, gemini-4-carbon (and deep-research-preview-04-2026 for search model only).`;

function extractGroundingFromResponse(response: any): {
  executedQueries: string[];
  sources: Array<{ title: string; uri: string }>;
} {
  const gm = response?.candidates?.[0]?.groundingMetadata;
  const executedQueries = Array.isArray(gm?.webSearchQueries)
    ? gm.webSearchQueries.map(String)
    : [];
  const seen = new Set<string>();
  const sources: Array<{ title: string; uri: string }> = [];
  for (const chunk of Array.isArray(gm?.groundingChunks) ? gm.groundingChunks : []) {
    const uri = String(chunk?.web?.uri || '').trim();
    if (!uri || !isSafeHttpUrl(uri) || seen.has(uri)) continue;
    seen.add(uri);
    sources.push({
      title: String(chunk?.web?.title || uri).slice(0, 140),
      uri,
    });
  }
  return { executedQueries, sources };
}

export async function runOnboardAgentDebrief(params: {
  principalUid: string;
  appOrigin: string;
  snapshot: AgentClientSnapshot;
  model?: ChatModelId;
  enableGoogleSearch?: boolean;
  focusPrompt?: string;
}): Promise<AgentDebriefReport> {
  const safeModel = resolveSafeAgentModel(params.model);
  const enableGoogleSearch = params.enableGoogleSearch !== false;
  const eventKind: AgentEventKind = params.snapshot.eventKind || 'manual_audit';
  const eventTitle =
    params.snapshot.eventTitle ||
    params.snapshot.activeBenchmarkRun?.suiteName ||
    params.snapshot.activeRun?.title ||
    'System Orchestration Audit';

  const { systemContextText, visionSummary } = await assembleSystem2020Context({
    principalUid: params.principalUid,
    appOrigin: params.appOrigin,
    snapshot: params.snapshot,
    enableGoogleSearch,
  });

  const det = buildDeterministicDiagnostics(params.snapshot);

  const userDirective = [
    `Event Type: ${eventKind}`,
    `Event Title: ${eventTitle}`,
    params.focusPrompt ? `User Focus Request: ${params.focusPrompt}` : '',
    '',
    'Produce a thorough, executive post-event debrief with full stage-by-stage rundown, root-cause diagnostics for any errors or weak scores, and concrete 1-click fix options in the `agent-actions-json` block.',
    enableGoogleSearch
      ? 'You have live Google Search and URL Context enabled — use them if verifying external facts, citations, domains, or documentation improves your diagnosis.'
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const ai = getGeminiClient();
  const response = await ai.models.generateContent({
    model: safeModel,
    contents: userDirective,
    config: {
      systemInstruction: `${ONBOARD_AGENT_SYSTEM_PROMPT}\n\n${systemContextText}`,
      ...(enableGoogleSearch ? { tools: [{ googleSearch: {} }, { urlContext: {} }] } : {}),
    },
  });

  const rawText = response.text ?? '';
  const { cleanMarkdown, parsedJson } = parseAgentStructuredResponse(rawText);
  const { executedQueries, sources } = extractGroundingFromResponse(response);

  const parsedVerdict =
    parsedJson?.verdict === 'healthy' ||
    parsedJson?.verdict === 'needs_attention' ||
    parsedJson?.verdict === 'error'
      ? parsedJson.verdict
      : det.verdict;

  const parsedHighlights = sanitizeStageHighlights(parsedJson?.stageHighlights);
  const parsedIssues = sanitizeIssues(parsedJson?.issues);
  const parsedFixes = sanitizeFixActions(parsedJson?.recommendedFixes);
  const parsedQuestions = Array.isArray(parsedJson?.suggestedQuestions)
    ? parsedJson!.suggestedQuestions.map((q) => String(q).trim()).filter(Boolean).slice(0, 4)
    : [];

  return {
    id: `debrief_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: new Date().toISOString(),
    eventKind,
    eventTitle,
    model: safeModel,
    verdict: parsedVerdict,
    headline:
      typeof parsedJson?.headline === 'string' && parsedJson.headline.trim()
        ? parsedJson.headline.trim().slice(0, 200)
        : parsedVerdict === 'error'
        ? `Errors detected in ${eventTitle}`
        : parsedVerdict === 'needs_attention'
        ? `${eventTitle} completed with optimization opportunities`
        : `${eventTitle} completed cleanly`,
    rundownMarkdown: cleanMarkdown || rawText || 'Debrief completed.',
    stageHighlights: parsedHighlights.length > 0 ? parsedHighlights : det.stageHighlights,
    issues: parsedIssues.length > 0 ? parsedIssues : det.issues,
    recommendedFixes: parsedFixes.length > 0 ? parsedFixes : det.recommendedFixes,
    suggestedQuestions: parsedQuestions.length > 0 ? parsedQuestions : det.suggestedQuestions,
    executedQueries,
    sources,
    contextVision: visionSummary,
  };
}

export async function runOnboardAgentAsk(params: {
  principalUid: string;
  appOrigin: string;
  snapshot: AgentClientSnapshot;
  message: string;
  history: Array<{ role: 'user' | 'model'; content: string }>;
  model?: ChatModelId;
  enableGoogleSearch?: boolean;
  customSystemInstruction?: string;
}): Promise<{
  reply: string;
  model: ChatModelId;
  verdict?: 'healthy' | 'needs_attention' | 'error';
  stageHighlights: AgentStageHighlight[];
  issues: AgentIssue[];
  recommendedFixes: AgentFixAction[];
  suggestedQuestions: string[];
  executedQueries: string[];
  sources: Array<{ title: string; uri: string }>;
  contextVision: AgentContextVisionSummary;
}> {
  const safeModel = resolveSafeAgentModel(params.model);
  const enableGoogleSearch = params.enableGoogleSearch !== false;

  const { systemContextText, visionSummary } = await assembleSystem2020Context({
    principalUid: params.principalUid,
    appOrigin: params.appOrigin,
    snapshot: params.snapshot,
    enableGoogleSearch,
  });

  const fullSystemInstruction = [
    ONBOARD_AGENT_SYSTEM_PROMPT,
    params.customSystemInstruction
      ? `Additional User Role Instruction:\n${params.customSystemInstruction}`
      : '',
    systemContextText,
  ]
    .filter(Boolean)
    .join('\n\n');

  const normalizedHistory = (Array.isArray(params.history) ? params.history : [])
    .filter(
      (h) =>
        h &&
        (h.role === 'user' || h.role === 'model') &&
        typeof h.content === 'string' &&
        h.content.trim().length > 0
    )
    .slice(-16)
    .map((h) => ({
      role: h.role,
      parts: [{ text: h.content }],
    }));

  const ai = getGeminiClient();
  const chat = ai.chats.create({
    model: safeModel,
    history: normalizedHistory,
    config: {
      systemInstruction: fullSystemInstruction,
      ...(enableGoogleSearch ? { tools: [{ googleSearch: {} }, { urlContext: {} }] } : {}),
    },
  });

  const response = await chat.sendMessage({ message: params.message.trim() });
  const rawText = response.text ?? '';
  const { cleanMarkdown, parsedJson } = parseAgentStructuredResponse(rawText);
  const { executedQueries, sources } = extractGroundingFromResponse(response);

  const verdict =
    parsedJson?.verdict === 'healthy' ||
    parsedJson?.verdict === 'needs_attention' ||
    parsedJson?.verdict === 'error'
      ? parsedJson.verdict
      : undefined;

  return {
    reply: cleanMarkdown || rawText,
    model: safeModel,
    verdict,
    stageHighlights: sanitizeStageHighlights(parsedJson?.stageHighlights),
    issues: sanitizeIssues(parsedJson?.issues),
    recommendedFixes: sanitizeFixActions(parsedJson?.recommendedFixes),
    suggestedQuestions: Array.isArray(parsedJson?.suggestedQuestions)
      ? parsedJson!.suggestedQuestions.map((q) => String(q).trim()).filter(Boolean).slice(0, 4)
      : [],
    executedQueries,
    sources,
    contextVision: visionSummary,
  };
}
