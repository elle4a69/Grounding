import crypto from 'crypto';
import {
  mergeSearchRunConfig,
  VALID_ANALYSIS_MODELS,
  VALID_SEARCH_MODELS,
} from '../lib/defaults.ts';
import type {
  BenchmarkRunRecord,
  OrchestrationEventItem,
  OrchestrationKind,
  OrchestrationPatchRecord,
  OrchestrationSessionView,
  OrchestrationStageRecord,
  OrchestrationStatus,
  SearchRunConfig,
  SearchRunRecord,
} from '../types/search.ts';

export class OrchestrationAbortedError extends Error {
  constructor(message = 'Orchestration was aborted by operator.') {
    super(message);
    this.name = 'OrchestrationAbortedError';
  }
}

interface InternalOrchestrationSession {
  id: string;
  kind: OrchestrationKind;
  title: string;
  status: OrchestrationStatus;
  startedAtMs: number;
  createdAt: string;
  updatedAt: string;
  currentStage: string;
  pauseCheckpointStage: string | null;
  progressPercent: number;
  stages: OrchestrationStageRecord[];
  events: OrchestrationEventItem[];
  appliedPatches: OrchestrationPatchRecord[];
  liveConfig: Partial<SearchRunConfig>;
  liveMetrics: {
    executedQueriesCount: number;
    sourcesCount: number;
    strippedBlockedCount: number;
    elapsedMs: number;
    completedCases?: number;
    totalCases?: number;
  };
  resultRunId: string | null;
  resultRun: SearchRunRecord | null;
  resultBenchmark: BenchmarkRunRecord | null;
  error: string | null;
  resumeHandle: {
    resolve: () => void;
    reject: (err: Error) => void;
  } | null;
}

const MAX_SESSIONS = 40;
const sessions = new Map<string, InternalOrchestrationSession>();

const ALLOWED_LIVE_PATCH_KEYS = new Set<keyof SearchRunConfig>([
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
]);

function pruneOldSessions() {
  if (sessions.size <= MAX_SESSIONS) return;
  const completed = Array.from(sessions.values())
    .filter((s) => s.status === 'completed' || s.status === 'failed' || s.status === 'aborted')
    .sort((a, b) => a.startedAtMs - b.startedAtMs);
  while (sessions.size > MAX_SESSIONS && completed.length > 0) {
    const oldest = completed.shift()!;
    sessions.delete(oldest.id);
  }
}

export function sanitizeLiveConfigPatch(raw: unknown): Partial<SearchRunConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const clean: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (!ALLOWED_LIVE_PATCH_KEYS.has(key as keyof SearchRunConfig)) continue;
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

  return clean as Partial<SearchRunConfig>;
}

function serializeSession(
  s: InternalOrchestrationSession,
  includeFullResults = true
): OrchestrationSessionView {
  const elapsedMs =
    s.status === 'completed' || s.status === 'failed' || s.status === 'aborted'
      ? s.liveMetrics.elapsedMs
      : Math.max(0, Date.now() - s.startedAtMs);

  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    currentStage: s.currentStage,
    pauseCheckpointStage: s.pauseCheckpointStage,
    progressPercent: s.progressPercent,
    stages: s.stages.map((st) => ({ ...st })),
    events: s.events.slice(-60),
    appliedPatches: s.appliedPatches.slice(-20),
    liveConfig: s.liveConfig,
    liveMetrics: {
      ...s.liveMetrics,
      elapsedMs,
    },
    resultRunId: s.resultRunId,
    ...(includeFullResults
      ? {
          resultRun: s.resultRun,
          resultBenchmark: s.resultBenchmark,
        }
      : {}),
    error: s.error,
  };
}

export function createOrchestrationSession(params: {
  kind: OrchestrationKind;
  title: string;
  initialConfig: Partial<SearchRunConfig>;
  stages: string[];
  totalCases?: number;
}): OrchestrationSessionView {
  const id = `orch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();
  const session: InternalOrchestrationSession = {
    id,
    kind: params.kind,
    title: params.title.slice(0, 120),
    status: 'running',
    startedAtMs: Date.now(),
    createdAt: nowIso,
    updatedAt: nowIso,
    currentStage: params.stages[0] || 'Initializing',
    pauseCheckpointStage: null,
    progressPercent: 5,
    stages: params.stages.map((stage, idx) => ({
      stage,
      status: idx === 0 ? 'running' : 'pending',
    })),
    events: [
      {
        id: `evt_${Date.now()}_0`,
        timestamp: nowIso,
        level: 'info',
        stage: params.stages[0] || 'Initializing',
        message: `Started ${params.kind.replace('_', ' ')} orchestration: ${params.title}`,
      },
    ],
    appliedPatches: [],
    liveConfig: JSON.parse(JSON.stringify(params.initialConfig || {})),
    liveMetrics: {
      executedQueriesCount: 0,
      sourcesCount: 0,
      strippedBlockedCount: 0,
      elapsedMs: 0,
      ...(params.totalCases !== undefined
        ? { completedCases: 0, totalCases: params.totalCases }
        : {}),
    },
    resultRunId: null,
    resultRun: null,
    resultBenchmark: null,
    error: null,
    resumeHandle: null,
  };

  sessions.set(id, session);
  pruneOldSessions();
  return serializeSession(session, false);
}

export function recordOrchestrationEvent(
  sessionId: string | undefined,
  event: {
    level: OrchestrationEventItem['level'];
    stage: string;
    message: string;
    detail?: string;
  }
) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s) return;
  const nowIso = new Date().toISOString();
  s.updatedAt = nowIso;
  s.events.push({
    id: `evt_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: nowIso,
    level: event.level,
    stage: event.stage,
    message: event.message,
    ...(event.detail ? { detail: event.detail } : {}),
  });
  if (s.events.length > 100) {
    s.events = s.events.slice(-80);
  }
}

export function updateOrchestrationStage(
  sessionId: string | undefined,
  stageName: string,
  status: OrchestrationStageRecord['status'],
  summary?: string,
  durationMs?: number
) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s) return;
  const nowIso = new Date().toISOString();
  s.updatedAt = nowIso;

  const existing = s.stages.find((st) => st.stage === stageName);
  if (existing) {
    existing.status = status;
    if (summary !== undefined) existing.summary = summary;
    if (durationMs !== undefined) existing.durationMs = durationMs;
  } else {
    s.stages.push({ stage: stageName, status, summary, durationMs });
  }

  if (status === 'running' || status === 'paused') {
    s.currentStage = stageName;
  }

  const total = Math.max(1, s.stages.length);
  const doneCount = s.stages.filter(
    (st) => st.status === 'completed' || st.status === 'skipped' || st.status === 'failed'
  ).length;
  s.progressPercent = Math.min(98, Math.max(5, Math.round((doneCount / total) * 100)));
}

export function updateOrchestrationMetrics(
  sessionId: string | undefined,
  metrics: Partial<InternalOrchestrationSession['liveMetrics']>
) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s) return;
  s.updatedAt = new Date().toISOString();
  s.liveMetrics = {
    ...s.liveMetrics,
    ...metrics,
    elapsedMs: Math.max(0, Date.now() - s.startedAtMs),
  };
}

/**
 * Real async checkpoint gate between orchestration stages or benchmark cases.
 * - If aborted: throws OrchestrationAbortedError cleanly.
 * - If pause was requested: holds execution at this exact boundary until resume() or abort().
 * - Always returns the latest liveConfig (including any hot-patches applied mid-flight or while paused).
 */
export async function checkpointOrchestration(
  sessionId: string | undefined,
  nextStageLabel: string
): Promise<Partial<SearchRunConfig> | null> {
  if (!sessionId) return null;
  const s = sessions.get(sessionId);
  if (!s) return null;

  if (s.status === 'aborted') {
    throw new OrchestrationAbortedError();
  }

  if (s.status === 'pause_requested' || s.status === 'paused') {
    s.status = 'paused';
    s.pauseCheckpointStage = nextStageLabel;
    s.currentStage = nextStageLabel;
    updateOrchestrationStage(sessionId, nextStageLabel, 'paused', 'Paused at safe stage checkpoint');
    recordOrchestrationEvent(sessionId, {
      level: 'checkpoint',
      stage: nextStageLabel,
      message: `Paused cleanly before "${nextStageLabel}". Inspect telemetry, apply a hot-patch, or click Resume (Go).`,
    });

    await new Promise<void>((resolve, reject) => {
      s.resumeHandle = { resolve, reject };
    });

    // Clear handle once woken up (abortOrchestrationSession may have mutated status while awaiting)
    s.resumeHandle = null;
    if ((s.status as OrchestrationStatus) === 'aborted') {
      throw new OrchestrationAbortedError();
    }

    s.pauseCheckpointStage = null;
    updateOrchestrationStage(sessionId, nextStageLabel, 'running');
    recordOrchestrationEvent(sessionId, {
      level: 'checkpoint',
      stage: nextStageLabel,
      message: `Resumed orchestration at "${nextStageLabel}" (${s.appliedPatches.length} hot-patch${
        s.appliedPatches.length === 1 ? '' : 'es'
      } active).`,
    });
  }

  return s.liveConfig;
}

export function pauseOrchestrationSession(sessionId: string): OrchestrationSessionView | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  if (s.status === 'running') {
    s.status = 'pause_requested';
    s.updatedAt = new Date().toISOString();
    recordOrchestrationEvent(sessionId, {
      level: 'checkpoint',
      stage: s.currentStage,
      message: 'Pause requested — holding cleanly at the next safe stage boundary.',
    });
  }
  return serializeSession(s, false);
}

export function patchOrchestrationSession(
  sessionId: string,
  rawPatch: unknown,
  note?: string
): { session: OrchestrationSessionView; appliedKeys: string[] } | null {
  const s = sessions.get(sessionId);
  if (!s) return null;

  const cleanPatch = sanitizeLiveConfigPatch(rawPatch);
  const appliedKeys = Object.keys(cleanPatch);
  if (appliedKeys.length === 0) {
    return { session: serializeSession(s, false), appliedKeys: [] };
  }

  // Merge cleanly (preserving nested stages object if partially patched)
  const mergedStages =
    cleanPatch.stages && typeof cleanPatch.stages === 'object'
      ? { ...(s.liveConfig.stages || {}), ...cleanPatch.stages }
      : s.liveConfig.stages;

  const nextPartial: Partial<SearchRunConfig> = {
    ...s.liveConfig,
    ...cleanPatch,
    ...(mergedStages ? { stages: mergedStages as SearchRunConfig['stages'] } : {}),
  };

  s.liveConfig =
    s.kind === 'search_run' ? mergeSearchRunConfig(nextPartial) : nextPartial;

  const nowIso = new Date().toISOString();
  s.updatedAt = nowIso;
  const patchRecord: OrchestrationPatchRecord = {
    id: `patch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: nowIso,
    note: (note || '').trim().slice(0, 200) || `Hot-patched ${appliedKeys.join(', ')}`,
    patchKeys: appliedKeys,
    configPatch: cleanPatch,
  };
  s.appliedPatches.push(patchRecord);

  recordOrchestrationEvent(sessionId, {
    level: 'patch',
    stage: s.pauseCheckpointStage || s.currentStage,
    message: `Applied live hot-patch (${appliedKeys.join(', ')})`,
    detail: patchRecord.note,
  });

  return { session: serializeSession(s, false), appliedKeys };
}

export function resumeOrchestrationSession(sessionId: string): OrchestrationSessionView | null {
  const s = sessions.get(sessionId);
  if (!s) return null;

  if (s.status === 'paused' || s.status === 'pause_requested') {
    s.status = 'running';
    s.updatedAt = new Date().toISOString();
    if (s.resumeHandle) {
      const handle = s.resumeHandle;
      s.resumeHandle = null;
      handle.resolve();
    } else {
      recordOrchestrationEvent(sessionId, {
        level: 'checkpoint',
        stage: s.currentStage,
        message: 'Cleared pending pause request — continuing without stopping.',
      });
    }
  }

  return serializeSession(s, false);
}

export function abortOrchestrationSession(sessionId: string): OrchestrationSessionView | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  if (s.status === 'completed' || s.status === 'failed' || s.status === 'aborted') {
    return serializeSession(s, false);
  }
  s.status = 'aborted';
  s.error = 'Aborted by operator.';
  s.updatedAt = new Date().toISOString();
  s.liveMetrics.elapsedMs = Math.max(0, Date.now() - s.startedAtMs);
  recordOrchestrationEvent(sessionId, {
    level: 'warn',
    stage: s.currentStage,
    message: 'Orchestration aborted by operator.',
  });
  if (s.resumeHandle) {
    const handle = s.resumeHandle;
    s.resumeHandle = null;
    handle.reject(new OrchestrationAbortedError());
  }
  return serializeSession(s, false);
}

export function completeOrchestrationSession(
  sessionId: string | undefined,
  result: { resultRun?: SearchRunRecord; resultBenchmark?: BenchmarkRunRecord }
) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s || s.status === 'aborted') return;
  s.status = 'completed';
  s.progressPercent = 100;
  s.pauseCheckpointStage = null;
  s.updatedAt = new Date().toISOString();
  s.liveMetrics.elapsedMs = Math.max(0, Date.now() - s.startedAtMs);
  if (result.resultRun) {
    s.resultRun = result.resultRun;
    s.resultRunId = result.resultRun.id;
  }
  if (result.resultBenchmark) {
    s.resultBenchmark = result.resultBenchmark;
  }
  recordOrchestrationEvent(sessionId, {
    level: 'info',
    stage: 'Completed',
    message: `Orchestration finished cleanly in ${(s.liveMetrics.elapsedMs / 1000).toFixed(1)}s.`,
  });
}

export function failOrchestrationSession(sessionId: string | undefined, errorMessage: string) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s || s.status === 'aborted') return;
  s.status = 'failed';
  s.pauseCheckpointStage = null;
  s.error = errorMessage;
  s.updatedAt = new Date().toISOString();
  s.liveMetrics.elapsedMs = Math.max(0, Date.now() - s.startedAtMs);
  recordOrchestrationEvent(sessionId, {
    level: 'error',
    stage: s.currentStage,
    message: `Orchestration failed: ${errorMessage}`,
  });
}

export function getOrchestrationSession(
  sessionId: string,
  includeFullResults = true
): OrchestrationSessionView | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  return serializeSession(s, includeFullResults);
}

export function listOrchestrationSessions(limit = 20): OrchestrationSessionView[] {
  return Array.from(sessions.values())
    .sort((a, b) => b.startedAtMs - a.startedAtMs)
    .slice(0, Math.min(Math.max(1, limit), 40))
    .map((s) => serializeSession(s, false));
}
