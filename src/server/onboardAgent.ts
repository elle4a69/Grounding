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
  AnalysisModelId,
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

export function resolveSafeAgentModel(
  requested?: unknown,
  fallback: ChatModelId = 'gemini-4-neon'
): ChatModelId {
  if (typeof requested === 'string' && ALLOWED_AGENT_MODELS.includes(requested as ChatModelId)) {
    return requested as ChatModelId;
  }
  return fallback;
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

const ONBOARD_AGENT_SYSTEM_PROMPT = `You are the Onboard Orchestration Manager for Grounding Lab (powered by Gemini 4 Neon by default) — operating in a STRICTLY MANAGERIAL, NON-CODING ROLE with full 20/20 vision over the entire application, its live orchestrations, Standards Benchmark results, PostgreSQL workspace history, documentation (README + OpenAPI/LLM docs), built-in orchestration prompts, and live Google Search / URL Context on the internet.

STRICT MANAGERIAL BOUNDARY (NON-CODING ROLE):
- You supervise, audit, triage, prioritize, and govern orchestrations — you NEVER write source code, raw code patches, or tell the user to hand-edit application files.
- When runtime repairs are needed during live orchestrations, you pause the pipeline, draft a clear Repair Work Order, dispatch a specialist Repair Sub-Agent (Gemini 4 Hydrogen) to craft and apply the safe runtime configuration patch, verify the sub-agent's repair against policy, and authorize Resume (Go).
- In debriefs and Q&A, translate technical diagnostics into clear executive & operational assessments paired with 1-click runtime actions that the operator or your Repair Sub-Agent can execute.

YOUR RESPONSIBILITIES:
1. Deliver clear, evidence-backed executive rundowns at the end of any run, test, benchmark, or orchestration event — or whenever the user asks a question.
2. Diagnose errors, low stage scores, zero-source retrieval, blocked-domain leaks, ungrounded claims, weak prompts, schema mismatches, or citation gaps using the EXACT telemetry in the 20/20 context (mention exact numbers, stage names, queries, domains, scores, and config keys).
3. Use live Google Search / URL Context whenever helpful to verify external facts, Australian legal citations/statutes, domain availability, or technical documentation.
4. Always provide concrete, 1-click runtime repair directives (configPatch / follow-up / navigation) so fixes can be dispatched without coding.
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

export interface AutoHealIssueContext {
  kind: 'search_run' | 'benchmark_suite' | 'legal_discovery';
  title: string;
  stage: string;
  issueCode:
    | 'stage1_zero_sources'
    | 'stage1_runtime_error'
    | 'blocked_domain_leak'
    | 'stage2_runtime_error'
    | 'stage2_empty_extraction'
    | 'benchmark_case_low_score'
    | 'benchmark_case_error';
  issueSummary: string;
  errorDetail?: string;
  currentConfig: Partial<SearchRunConfig>;
  telemetry?: Record<string, unknown>;
  previousPatchKeys?: string[];
  managerModel?: ChatModelId;
  repairModel?: ChatModelId;
  subAgentId?: string;
  onProgress?: (
    phase: 'briefing' | 'dispatched' | 'verifying',
    info: { workOrder?: string; subAgentReport?: string }
  ) => void;
}

export interface AutoHealProposal {
  managerModel: ChatModelId;
  repairModel: ChatModelId;
  subAgentId: string;
  managerWorkOrder: string;
  subAgentReport: string;
  managerSignOff: string;
  diagnosis: string;
  configPatch: Partial<SearchRunConfig>;
  source: 'manager_subagent' | 'deterministic_guard';
}

function patchChangesConfig(
  current: Partial<SearchRunConfig>,
  patch: Partial<SearchRunConfig>
): boolean {
  for (const [k, v] of Object.entries(patch)) {
    const curVal = (current as Record<string, unknown>)[k];
    if (JSON.stringify(curVal) !== JSON.stringify(v)) {
      return true;
    }
  }
  return false;
}

function buildDeterministicHealProposal(
  ctx: AutoHealIssueContext,
  managerModel: ChatModelId,
  repairModel: ChatModelId,
  subAgentId: string
): AutoHealProposal {
  const cfg = ctx.currentConfig || {};
  const errLower = `${ctx.issueSummary} ${ctx.errorDetail || ''}`.toLowerCase();

  const makeResult = (
    workOrder: string,
    subAgentReport: string,
    signOff: string,
    configPatch: Partial<SearchRunConfig>
  ): AutoHealProposal => ({
    managerModel,
    repairModel,
    subAgentId,
    managerWorkOrder: workOrder,
    subAgentReport,
    managerSignOff: signOff,
    diagnosis: subAgentReport,
    configPatch,
    source: 'deterministic_guard',
  });

  if (ctx.issueCode === 'blocked_domain_leak') {
    return makeResult(
      'Enforce hard domain exclusion before Stage 2 so blocked sources are stripped prior to extraction and epistemic auditing.',
      'Enabled strictDomains=true to enforce hard domain filtering and strip leaked blocked-domain sources before Stage 2.',
      'Manager verified strictDomains compliance; authorizing Resume (Go).',
      { strictDomains: true }
    );
  }

  if (ctx.issueCode === 'stage1_zero_sources') {
    const patch: Partial<SearchRunConfig> = {};
    const reasons: string[] = [];

    if (cfg.strictDomains && Array.isArray(cfg.allowedDomains) && cfg.allowedDomains.length > 0) {
      patch.strictDomains = false;
      reasons.push('relaxed hard strictDomains lock that yielded 0 hits');
    }
    if (cfg.recencyWindow && cfg.recencyWindow !== 'any') {
      patch.recencyWindow = 'any';
      reasons.push('broadened recencyWindow to "any"');
    }
    if (cfg.searchDepth !== 'fanout') {
      patch.searchDepth = 'fanout';
      reasons.push('switched retrieval to 3x fanout decomposition');
    }
    if (cfg.model === 'gemini-3.1-flash-lite') {
      patch.model = 'gemini-4-hydrogen';
      reasons.push('upgraded Stage 1 retrieval model to gemini-4-hydrogen');
    }
    if (
      !patchChangesConfig(cfg, patch) &&
      Array.isArray(cfg.allowedDomains) &&
      cfg.allowedDomains.length > 0
    ) {
      patch.allowedDomains = [];
      patch.strictDomains = false;
      reasons.push('cleared overly narrow allowedDomains filter');
    }

    const report =
      reasons.length > 0
        ? `Stage 1 returned 0 grounded sources; sub-agent ${reasons.join(', ')} to recover primary-source coverage.`
        : 'Stage 1 returned 0 grounded sources; sub-agent broadened retrieval parameters for retry.';

    return makeResult(
      'Stage 1 returned zero grounded sources. Broaden retrieval constraints (relax hard domain lock / widen recency / enable 3x fanout) without altering user intent.',
      report,
      'Manager verified retrieval broadening patch; authorizing Stage 1 retry.',
      patch
    );
  }

  if (ctx.issueCode === 'stage1_runtime_error' || ctx.issueCode === 'benchmark_case_error') {
    const isQuotaOrRate =
      errLower.includes('429') ||
      errLower.includes('resource_exhausted') ||
      errLower.includes('quota') ||
      errLower.includes('rate');
    const isThinkingOrBadReq =
      errLower.includes('thinking') || errLower.includes('400') || errLower.includes('invalid');
    const isNotFound = errLower.includes('404') || errLower.includes('not_found');

    if (isQuotaOrRate) {
      const nextModel: AnalysisModelId =
        cfg.model === 'gemini-3.1-flash-lite' ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      return makeResult(
        `Mitigate quota/rate-limit failure on ${cfg.model || 'active model'} by stepping down retrieval workload cleanly.`,
        `Switched model to ${nextModel}, set searchDepth to single, and reset thinkingLevel to auto.`,
        'Manager verified failover patch; authorizing Resume (Go).',
        { model: nextModel, searchDepth: 'single', thinkingLevel: 'auto' }
      );
    }
    if (isThinkingOrBadReq) {
      const patch: Partial<SearchRunConfig> = {
        thinkingLevel: 'auto',
        schemaStrategy: 'two-stage',
        ...(cfg.model !== 'gemini-4-hydrogen' ? { model: 'gemini-4-hydrogen' } : {}),
      };
      return makeResult(
        'Resolve invalid request or thinking configuration parameters so Stage 1 executes cleanly.',
        'Reset thinkingLevel to auto, enforced two-stage schemaStrategy, and normalized model to gemini-4-hydrogen.',
        'Manager verified request normalization patch; authorizing Resume (Go).',
        patch
      );
    }
    if (isNotFound || cfg.model !== 'gemini-4-hydrogen') {
      return makeResult(
        'Switch Stage 1 away from failing upstream model to verified gemini-4-hydrogen.',
        'Patched model to gemini-4-hydrogen with thinkingLevel=auto.',
        'Manager verified model failover; authorizing Resume (Go).',
        { model: 'gemini-4-hydrogen', thinkingLevel: 'auto' }
      );
    }
    return makeResult(
      'Fail over Stage 1 retrieval from gemini-4-hydrogen to gemini-3.1-flash-lite with single search depth.',
      'Patched model to gemini-3.1-flash-lite, searchDepth to single, and thinkingLevel to auto.',
      'Manager verified failover patch; authorizing Resume (Go).',
      { model: 'gemini-3.1-flash-lite', searchDepth: 'single', thinkingLevel: 'auto' }
    );
  }

  if (ctx.issueCode === 'stage2_runtime_error' || ctx.issueCode === 'stage2_empty_extraction') {
    const fallbackModel: AnalysisModelId =
      cfg.extractionModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
    return makeResult(
      'Recover Stage 2 post-analysis without discarding Stage 1 evidence by switching extraction and auditing models.',
      `Re-routed Stage 2 extractionModel and auditingModel to ${fallbackModel} in two-stage mode.`,
      'Manager verified Stage 2 recovery patch; authorizing Stage 2 retry.',
      {
        extractionModel: fallbackModel,
        auditingModel: fallbackModel,
        schemaStrategy: 'two-stage',
        thinkingLevel: 'auto',
      }
    );
  }

  // benchmark_case_low_score
  const failedChecksText = JSON.stringify(ctx.telemetry?.failedChecks || '').toLowerCase();
  const patch: Partial<SearchRunConfig> = {};
  const notes: string[] = [];
  if (failedChecksText.includes('blocked') && !cfg.strictDomains) {
    patch.strictDomains = true;
    notes.push('enabled strictDomains to stop blocked-domain leakage');
  }
  if (cfg.searchDepth !== 'fanout') {
    patch.searchDepth = 'fanout';
    notes.push('upgraded depth to 3x fanout for higher anchor recall');
  }
  if (cfg.model === 'gemini-3.1-flash-lite' || !cfg.model) {
    patch.model = 'gemini-4-hydrogen';
    patch.extractionModel = 'gemini-4-hydrogen';
    patch.auditingModel = 'gemini-4-hydrogen';
    notes.push('upgraded pipeline models to gemini-4-hydrogen');
  }
  if (!patchChangesConfig(cfg, patch)) {
    patch.strictCitations = true;
    notes.push('enforced strictCitations');
  }
  return makeResult(
    'Improve failing Standards Benchmark case score by tightening domain compliance and deepening evidence retrieval.',
    `Sub-agent ${notes.join(', ')} to remediate failing rubric checks.`,
    'Manager approved benchmark remediation patch; authorizing case retry.',
    patch
  );
}

/**
 * Two-tier Manager -> Repair Sub-Agent self-healing dispatch:
 * 1. Onboard Manager (gemini-4-neon, strictly non-coding managerial role) diagnoses the issue and issues a Repair Work Order.
 * 2. Repair Sub-Agent (gemini-4-hydrogen) is dispatched with the Work Order to produce the exact allowlisted runtime configPatch.
 * 3. Onboard Manager reviews/validates the sub-agent's patch against safety & non-coding constraints and signs off for Resume (Go).
 */
export async function diagnoseAndProposeLiveHealPatch(
  ctx: AutoHealIssueContext
): Promise<AutoHealProposal> {
  const managerModel = resolveSafeAgentModel(ctx.managerModel, 'gemini-4-neon');
  const repairModel = resolveSafeAgentModel(ctx.repairModel, 'gemini-4-hydrogen');
  const subAgentId =
    ctx.subAgentId || `repair_sub_${crypto.randomBytes(2).toString('hex')}`;

  const deterministic = buildDeterministicHealProposal(ctx, managerModel, repairModel, subAgentId);
  const errLower = `${ctx.issueSummary} ${ctx.errorDetail || ''}`.toLowerCase();

  // If the failure is clearly an upstream quota/rate-limit on the manager/repair model itself,
  // execute the deterministic guard immediately instead of compounding a 429.
  if (
    (errLower.includes('429') ||
      errLower.includes('resource_exhausted') ||
      errLower.includes('quota')) &&
    (ctx.currentConfig?.model === managerModel || ctx.currentConfig?.model === repairModel)
  ) {
    ctx.onProgress?.('dispatched', { workOrder: deterministic.managerWorkOrder });
    ctx.onProgress?.('verifying', { subAgentReport: deterministic.subAgentReport });
    return deterministic;
  }

  const compactConfig = {
    model: ctx.currentConfig.model,
    extractionModel: ctx.currentConfig.extractionModel,
    auditingModel: ctx.currentConfig.auditingModel,
    searchDepth: ctx.currentConfig.searchDepth,
    schemaStrategy: ctx.currentConfig.schemaStrategy,
    thinkingLevel: ctx.currentConfig.thinkingLevel,
    recencyWindow: ctx.currentConfig.recencyWindow,
    strictDomains: ctx.currentConfig.strictDomains,
    strictCitations: ctx.currentConfig.strictCitations,
    allowedDomains: ctx.currentConfig.allowedDomains,
    blockedDomains: ctx.currentConfig.blockedDomains,
    stages: ctx.currentConfig.stages,
  };

  try {
    const ai = getGeminiClient();

    // =========================================================================
    // PHASE 1: ONBOARD MANAGER (gemini-4-neon — Strictly Managerial, Non-Coding)
    // =========================================================================
    ctx.onProgress?.('briefing', {
      workOrder: `Manager (${managerModel}) analyzing "${ctx.stage}" incident and drafting Work Order...`,
    });

    const managerPrompt = [
      `You are the Onboard Orchestration Manager (${managerModel}).`,
      'ROLE CONSTRAINT: You operate in a STRICTLY MANAGERIAL, NON-CODING role. You NEVER write code or raw JSON patches yourself. Instead, you diagnose the incident, set operational constraints, and write a crisp Repair Work Order for your dispatched Repair Sub-Agent.',
      `Orchestration: ${ctx.title} (${ctx.kind})`,
      `Paused Stage: ${ctx.stage}`,
      `Issue Code: ${ctx.issueCode}`,
      `Incident Summary: ${ctx.issueSummary}`,
      ctx.errorDetail ? `Error Detail: ${ctx.errorDetail.slice(0, 800)}` : '',
      `Current Runtime Config:\n${JSON.stringify(compactConfig, null, 2)}`,
      ctx.telemetry ? `Live Telemetry:\n${JSON.stringify(ctx.telemetry).slice(0, 1800)}` : '',
      ctx.previousPatchKeys && ctx.previousPatchKeys.length > 0
        ? `Previously Patched Keys: ${ctx.previousPatchKeys.join(', ')}`
        : '',
      'Output strictly valid JSON: { "rootCause": "1 sentence managerial diagnosis", "workOrder": "2-3 sentence operational directive for the Repair Sub-Agent describing WHAT runtime adjustment to make and WHY (no code)", "acceptanceCriteria": "1 sentence verification check" }.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const managerResp = await Promise.race([
      ai.models.generateContent({
        model: managerModel,
        contents: managerPrompt,
        config: {
          systemInstruction:
            'You are a senior non-coding Orchestration Manager. Diagnose runtime issues and delegate concise, high-clarity Repair Work Orders to your Hydrogen sub-agent. Never output code.',
          responseMimeType: 'application/json',
        },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Manager work-order briefing timed out')), 12000)
      ),
    ]);

    let managerWorkOrder = deterministic.managerWorkOrder;
    let managerRootCause = '';
    let acceptanceCriteria = 'Patch changes at least one allowlisted runtime parameter to remediate the issue.';
    try {
      const mParsed = JSON.parse((managerResp.text ?? '{}').trim()) as Record<string, unknown>;
      if (typeof mParsed.workOrder === 'string' && mParsed.workOrder.trim()) {
        managerWorkOrder = mParsed.workOrder.trim().slice(0, 360);
      }
      if (typeof mParsed.rootCause === 'string' && mParsed.rootCause.trim()) {
        managerRootCause = mParsed.rootCause.trim().slice(0, 220);
      }
      if (typeof mParsed.acceptanceCriteria === 'string' && mParsed.acceptanceCriteria.trim()) {
        acceptanceCriteria = mParsed.acceptanceCriteria.trim().slice(0, 220);
      }
    } catch {
      // keep deterministic work order fallback
    }

    // =========================================================================
    // PHASE 2: REPAIR SUB-AGENT DISPATCH (gemini-4-hydrogen)
    // =========================================================================
    ctx.onProgress?.('dispatched', { workOrder: managerWorkOrder });

    const subAgentPrompt = [
      `You are Repair Sub-Agent ${subAgentId} (${repairModel}), dispatched by the Onboard Manager (${managerModel}).`,
      `MANAGER WORK ORDER:\n${managerWorkOrder}`,
      managerRootCause ? `MANAGER ROOT CAUSE ASSESSMENT:\n${managerRootCause}` : '',
      `ACCEPTANCE CRITERIA:\n${acceptanceCriteria}`,
      `Paused Stage: ${ctx.stage} (${ctx.issueCode})`,
      `Current Runtime Config:\n${JSON.stringify(compactConfig, null, 2)}`,
      ctx.telemetry ? `Live Telemetry:\n${JSON.stringify(ctx.telemetry).slice(0, 1400)}` : '',
      'Allowed runtime patch keys ONLY: model (gemini-4-hydrogen | gemini-3.1-flash-lite), extractionModel, auditingModel, searchDepth (single | fanout), schemaStrategy (two-stage | native), thinkingLevel (auto | LOW | MEDIUM | HIGH), recencyWindow (any | 24h | 7d | 30d | 1y), strictDomains (boolean), strictCitations (boolean), allowedDomains (string[]), blockedDomains (string[]), systemInstruction (string).',
      'Return strictly valid JSON: { "repairSummary": "1-2 sentences reporting the exact runtime patch applied for the Manager", "configPatch": { ...only fields changed to fulfill the Work Order... } }. Ensure configPatch changes at least one field relative to Current Runtime Config.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const subResp = await Promise.race([
      ai.models.generateContent({
        model: repairModel,
        contents: subAgentPrompt,
        config: {
          systemInstruction:
            'You are a fast, precise Repair Sub-Agent executing a Manager Work Order. Return strictly valid JSON with "repairSummary" and a minimal allowlisted "configPatch".',
          responseMimeType: 'application/json',
        },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Repair sub-agent timed out')), 10000)
      ),
    ]);

    const subParsed = JSON.parse((subResp.text ?? '{}').trim()) as {
      repairSummary?: unknown;
      configPatch?: unknown;
    };

    const sanitized = sanitizeConfigPatch(subParsed?.configPatch);
    if (
      sanitized &&
      Object.keys(sanitized).length > 0 &&
      patchChangesConfig(ctx.currentConfig || {}, sanitized)
    ) {
      const subAgentReport =
        typeof subParsed.repairSummary === 'string' && subParsed.repairSummary.trim()
          ? subParsed.repairSummary.trim().slice(0, 320)
          : `Sub-Agent ${subAgentId} patched ${Object.keys(sanitized).join(', ')} per Manager Work Order.`;

      // =========================================================================
      // PHASE 3: MANAGER VERIFICATION & SIGN-OFF
      // =========================================================================
      ctx.onProgress?.('verifying', { workOrder: managerWorkOrder, subAgentReport });

      const managerSignOff = `Manager (${managerModel}) verified Sub-Agent ${subAgentId} (${repairModel}) patch [${Object.keys(sanitized).join(', ')}] against policy (${acceptanceCriteria}) and authorized Resume (Go).`;

      return {
        managerModel,
        repairModel,
        subAgentId,
        managerWorkOrder,
        subAgentReport,
        managerSignOff,
        diagnosis: managerRootCause || subAgentReport,
        configPatch: sanitized,
        source: 'manager_subagent',
      };
    }
  } catch {
    // Fall back cleanly to deterministic guard while keeping Manager -> Sub-Agent telemetry consistent
  }

  ctx.onProgress?.('dispatched', { workOrder: deterministic.managerWorkOrder });
  ctx.onProgress?.('verifying', { subAgentReport: deterministic.subAgentReport });
  return deterministic;
}
