import crypto from 'crypto';
import {
  mergeSearchRunConfig,
  VALID_ANALYSIS_MODELS,
  VALID_SEARCH_MODELS,
} from '../lib/defaults.ts';
import type {
  ActiveRepairSubAgentView,
  BenchmarkRunRecord,
  ChatModelId,
  OrchestrationAutoHealRecord,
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

export interface AutoHealTriggerInput {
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
  telemetry?: Record<string, unknown>;
}

export type AutoHealPlannerFn = (ctx: {
  kind: OrchestrationKind;
  title: string;
  stage: string;
  issueCode: AutoHealTriggerInput['issueCode'];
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
}) => Promise<{
  managerModel: ChatModelId;
  repairModel: ChatModelId;
  subAgentId: string;
  managerWorkOrder: string;
  subAgentReport: string;
  managerSignOff: string;
  diagnosis: string;
  configPatch: Partial<SearchRunConfig>;
  source: 'manager_subagent' | 'deterministic_guard';
}>;

let registeredAutoHealPlanner: AutoHealPlannerFn | null = null;

export function registerAutoHealPlanner(fn: AutoHealPlannerFn) {
  registeredAutoHealPlanner = fn;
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
  autoHealEnabled: boolean;
  maxAutoHealAttempts: number;
  autoHealAttempts: number;
  managerModel: ChatModelId;
  repairSubAgentModel: ChatModelId;
  activeSubAgent: ActiveRepairSubAgentView | null;
  autoHealHistory: OrchestrationAutoHealRecord[];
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
    autoHealEnabled: s.autoHealEnabled,
    maxAutoHealAttempts: s.maxAutoHealAttempts,
    autoHealAttempts: s.autoHealAttempts,
    managerModel: s.managerModel,
    repairSubAgentModel: s.repairSubAgentModel,
    activeSubAgent: s.activeSubAgent ? { ...s.activeSubAgent } : null,
    autoHealHistory: s.autoHealHistory.slice(-10),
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
  autoHealEnabled?: boolean;
  maxAutoHealAttempts?: number;
  managerModel?: ChatModelId;
  repairSubAgentModel?: ChatModelId;
}): OrchestrationSessionView {
  const id = `orch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();
  const autoHealEnabled = params.autoHealEnabled !== false;
  const maxAutoHealAttempts = Math.min(
    3,
    Math.max(1, Math.round(params.maxAutoHealAttempts ?? 2))
  );
  const managerModel: ChatModelId =
    params.managerModel && VALID_ANALYSIS_MODELS.includes(params.managerModel)
      ? params.managerModel
      : 'gemini-4-neon';
  const repairSubAgentModel: ChatModelId =
    params.repairSubAgentModel && VALID_ANALYSIS_MODELS.includes(params.repairSubAgentModel)
      ? params.repairSubAgentModel
      : 'gemini-4-hydrogen';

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
    autoHealEnabled,
    maxAutoHealAttempts,
    autoHealAttempts: 0,
    managerModel,
    repairSubAgentModel,
    activeSubAgent: null,
    autoHealHistory: [],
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
        message: `Started ${params.kind.replace('_', ' ')} orchestration: ${params.title}${
          autoHealEnabled
            ? ` (Auto-Heal ON · Manager: ${managerModel} -> Sub-Agent: ${repairSubAgentModel})`
            : ''
        }`,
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

export function setOrchestrationAutoHeal(
  sessionId: string,
  enabled: boolean,
  options?: {
    maxAttempts?: number;
    managerModel?: ChatModelId;
    repairSubAgentModel?: ChatModelId;
  }
): OrchestrationSessionView | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.autoHealEnabled = Boolean(enabled);
  if (typeof options?.maxAttempts === 'number' && Number.isFinite(options.maxAttempts)) {
    s.maxAutoHealAttempts = Math.min(3, Math.max(1, Math.round(options.maxAttempts)));
  }
  if (options?.managerModel && VALID_ANALYSIS_MODELS.includes(options.managerModel)) {
    s.managerModel = options.managerModel;
  }
  if (options?.repairSubAgentModel && VALID_ANALYSIS_MODELS.includes(options.repairSubAgentModel)) {
    s.repairSubAgentModel = options.repairSubAgentModel;
  }
  s.updatedAt = new Date().toISOString();
  recordOrchestrationEvent(sessionId, {
    level: 'heal',
    stage: s.currentStage,
    message: s.autoHealEnabled
      ? `Auto-Heal enabled (Manager: ${s.managerModel} -> Sub-Agent: ${s.repairSubAgentModel} · budget ${s.autoHealAttempts}/${s.maxAutoHealAttempts}).`
      : 'Auto-Heal disabled for this session.',
  });
  return serializeSession(s, false);
}

/**
 * Autonomous Manager -> Repair Sub-Agent Self-Healing cycle when an issue arises mid-orchestration:
 * 1. Onboard Manager (gemini-4-neon, non-coding) pauses the system cleanly (`status = 'auto_healing'`).
 * 2. Onboard Manager drafts a Repair Work Order and dispatches a Repair Sub-Agent (gemini-4-hydrogen).
 * 3. Repair Sub-Agent computes the minimal allowlisted runtime configPatch and reports back.
 * 4. Onboard Manager verifies/applies the patch, signs off, clears activeSubAgent, and Resumes (Go).
 */
export async function triggerAutonomousAutoHeal(
  sessionId: string | undefined,
  issue: AutoHealTriggerInput
): Promise<{
  healed: boolean;
  patchedConfig: Partial<SearchRunConfig> | null;
  record?: OrchestrationAutoHealRecord;
}> {
  if (!sessionId) return { healed: false, patchedConfig: null };
  const s = sessions.get(sessionId);
  if (!s) return { healed: false, patchedConfig: null };

  if (s.status === 'aborted') {
    throw new OrchestrationAbortedError();
  }
  if (!s.autoHealEnabled) {
    return { healed: false, patchedConfig: null };
  }

  const startedAt = Date.now();
  const subAgentId = `repair_sub_${s.autoHealAttempts + 1}_${crypto.randomBytes(2).toString('hex')}`;

  if (s.autoHealAttempts >= s.maxAutoHealAttempts) {
    const exhaustedRecord: OrchestrationAutoHealRecord = {
      id: `heal_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      attempt: s.autoHealAttempts,
      timestamp: new Date().toISOString(),
      stage: issue.stage,
      issueCode: issue.issueCode,
      issueSummary: issue.issueSummary,
      managerModel: s.managerModel,
      repairModel: s.repairSubAgentModel,
      subAgentId,
      managerWorkOrder: 'Auto-Heal intervention budget exhausted.',
      subAgentReport: 'No sub-agent dispatched.',
      managerSignOff: 'Continuing orchestration without further automatic retries.',
      diagnosis: `Auto-Heal budget reached (${s.autoHealAttempts}/${s.maxAutoHealAttempts}). Continuing without further automatic retries.`,
      source: 'deterministic_guard',
      patchKeys: [],
      configPatch: {},
      outcome: 'budget_exhausted',
      durationMs: 0,
    };
    s.autoHealHistory.push(exhaustedRecord);
    recordOrchestrationEvent(sessionId, {
      level: 'warn',
      stage: issue.stage,
      message: exhaustedRecord.diagnosis,
    });
    return { healed: false, patchedConfig: null, record: exhaustedRecord };
  }

  // STEP 1: MANAGER PAUSES THE SYSTEM CLEANLY
  const attemptNum = s.autoHealAttempts + 1;
  s.autoHealAttempts = attemptNum;
  s.status = 'auto_healing';
  s.pauseCheckpointStage = issue.stage;
  s.currentStage = issue.stage;
  s.activeSubAgent = {
    id: subAgentId,
    managerModel: s.managerModel,
    repairModel: s.repairSubAgentModel,
    stage: issue.stage,
    workOrder: `Manager (${s.managerModel}) diagnosing incident and preparing Repair Work Order...`,
    status: 'briefing',
    startedAt: new Date().toISOString(),
  };
  s.updatedAt = new Date().toISOString();
  updateOrchestrationStage(
    sessionId,
    issue.stage,
    'paused',
    `Auto-Heal #${attemptNum}: Manager (${s.managerModel}) paused pipeline`
  );
  recordOrchestrationEvent(sessionId, {
    level: 'heal',
    stage: issue.stage,
    message: `Manager (${s.managerModel}) detected issue in "${issue.stage}" and paused orchestration: ${issue.issueSummary}`,
    detail: issue.errorDetail ? issue.errorDetail.slice(0, 260) : undefined,
  });

  // STEP 2: MANAGER ISSUES WORK ORDER & DISPATCHES REPAIR SUB-AGENT (gemini-4-hydrogen)
  let proposal: {
    managerModel: ChatModelId;
    repairModel: ChatModelId;
    subAgentId: string;
    managerWorkOrder: string;
    subAgentReport: string;
    managerSignOff: string;
    diagnosis: string;
    configPatch: Partial<SearchRunConfig>;
    source: 'manager_subagent' | 'deterministic_guard';
  };

  if (registeredAutoHealPlanner) {
    proposal = await registeredAutoHealPlanner({
      kind: s.kind,
      title: s.title,
      stage: issue.stage,
      issueCode: issue.issueCode,
      issueSummary: issue.issueSummary,
      errorDetail: issue.errorDetail,
      currentConfig: s.liveConfig,
      telemetry: issue.telemetry,
      previousPatchKeys: s.appliedPatches.flatMap((p) => p.patchKeys),
      managerModel: s.managerModel,
      repairModel: s.repairSubAgentModel,
      subAgentId,
      onProgress: (phase, info) => {
        if (!s.activeSubAgent) return;
        s.activeSubAgent.status = phase;
        if (info.workOrder) s.activeSubAgent.workOrder = info.workOrder;
        s.updatedAt = new Date().toISOString();
        if (phase === 'dispatched') {
          updateOrchestrationStage(
            sessionId,
            issue.stage,
            'paused',
            `Dispatched Sub-Agent ${subAgentId} (${s.repairSubAgentModel})`
          );
          recordOrchestrationEvent(sessionId, {
            level: 'heal',
            stage: issue.stage,
            message: `Manager (${s.managerModel}) issued Work Order & dispatched Repair Sub-Agent ${subAgentId} (${s.repairSubAgentModel}).`,
            detail: info.workOrder,
          });
        } else if (phase === 'verifying') {
          updateOrchestrationStage(
            sessionId,
            issue.stage,
            'paused',
            `Manager (${s.managerModel}) verifying Sub-Agent ${subAgentId} repair`
          );
          recordOrchestrationEvent(sessionId, {
            level: 'heal',
            stage: issue.stage,
            message: `Sub-Agent ${subAgentId} (${s.repairSubAgentModel}) submitted repair for Manager (${s.managerModel}) sign-off.`,
            detail: info.subAgentReport,
          });
        }
      },
    });
  } else {
    proposal = {
      managerModel: s.managerModel,
      repairModel: s.repairSubAgentModel,
      subAgentId,
      managerWorkOrder: 'No diagnostic planner registered.',
      subAgentReport: 'Unable to execute automatic repair.',
      managerSignOff: 'No patch applied.',
      diagnosis: 'No diagnostic planner registered; unable to generate automatic patch.',
      configPatch: {},
      source: 'deterministic_guard',
    };
  }

  // Respect operator Abort if clicked while diagnosing/repairing
  if ((s.status as OrchestrationStatus) === 'aborted') {
    s.activeSubAgent = null;
    const abortedRec: OrchestrationAutoHealRecord = {
      id: `heal_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      attempt: attemptNum,
      timestamp: new Date().toISOString(),
      stage: issue.stage,
      issueCode: issue.issueCode,
      issueSummary: issue.issueSummary,
      managerModel: proposal.managerModel,
      repairModel: proposal.repairModel,
      subAgentId: proposal.subAgentId,
      managerWorkOrder: proposal.managerWorkOrder,
      subAgentReport: proposal.subAgentReport,
      managerSignOff: 'Aborted by operator before resume.',
      diagnosis: proposal.diagnosis,
      source: proposal.source,
      patchKeys: [],
      configPatch: {},
      outcome: 'aborted',
      durationMs: Date.now() - startedAt,
    };
    s.autoHealHistory.push(abortedRec);
    throw new OrchestrationAbortedError();
  }

  // STEP 3: MANAGER SANITIZES & APPLIES SUB-AGENT PATCH
  const sanitizedPatch = sanitizeLiveConfigPatch(proposal.configPatch);
  const patchKeys = Object.keys(sanitizedPatch);

  if (patchKeys.length === 0) {
    s.activeSubAgent = null;
    s.status = 'running';
    s.pauseCheckpointStage = null;
    updateOrchestrationStage(sessionId, issue.stage, 'running');
    const noPatchRec: OrchestrationAutoHealRecord = {
      id: `heal_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      attempt: attemptNum,
      timestamp: new Date().toISOString(),
      stage: issue.stage,
      issueCode: issue.issueCode,
      issueSummary: issue.issueSummary,
      managerModel: proposal.managerModel,
      repairModel: proposal.repairModel,
      subAgentId: proposal.subAgentId,
      managerWorkOrder: proposal.managerWorkOrder,
      subAgentReport: proposal.subAgentReport,
      managerSignOff: 'Manager found no safe additional config patch; resuming.',
      diagnosis: proposal.diagnosis,
      source: proposal.source,
      patchKeys: [],
      configPatch: {},
      outcome: 'no_safe_patch',
      durationMs: Date.now() - startedAt,
    };
    s.autoHealHistory.push(noPatchRec);
    recordOrchestrationEvent(sessionId, {
      level: 'warn',
      stage: issue.stage,
      message: `Manager (${s.managerModel}) found no additional safe patch from Sub-Agent ${subAgentId}; resuming.`,
      detail: proposal.diagnosis,
    });
    return { healed: false, patchedConfig: null, record: noPatchRec };
  }

  patchOrchestrationSession(
    sessionId,
    sanitizedPatch,
    `[Auto-Heal #${attemptNum} · Manager ${proposal.managerModel} -> Sub-Agent ${proposal.subAgentId} (${proposal.repairModel})] ${proposal.subAgentReport}`
  );

  // Brief settle window so live pollers visibly observe the paused -> patched -> verifying transition
  await new Promise((resolve) => setTimeout(resolve, 450));

  if ((s.status as OrchestrationStatus) === 'aborted') {
    s.activeSubAgent = null;
    throw new OrchestrationAbortedError();
  }

  // STEP 4: MANAGER SIGNS OFF & RESUMES THE SYSTEM (GO!)
  s.activeSubAgent = null;
  s.status = 'running';
  s.pauseCheckpointStage = null;
  s.updatedAt = new Date().toISOString();
  updateOrchestrationStage(
    sessionId,
    issue.stage,
    'running',
    `Resumed after Sub-Agent ${proposal.subAgentId} repair (${patchKeys.join(', ')})`
  );

  const healRecord: OrchestrationAutoHealRecord = {
    id: `heal_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    attempt: attemptNum,
    timestamp: new Date().toISOString(),
    stage: issue.stage,
    issueCode: issue.issueCode,
    issueSummary: issue.issueSummary,
    managerModel: proposal.managerModel,
    repairModel: proposal.repairModel,
    subAgentId: proposal.subAgentId,
    managerWorkOrder: proposal.managerWorkOrder,
    subAgentReport: proposal.subAgentReport,
    managerSignOff: proposal.managerSignOff,
    diagnosis: proposal.diagnosis,
    source: proposal.source,
    patchKeys,
    configPatch: sanitizedPatch,
    outcome: 'healed_and_resumed',
    durationMs: Date.now() - startedAt,
  };
  s.autoHealHistory.push(healRecord);

  recordOrchestrationEvent(sessionId, {
    level: 'heal',
    stage: issue.stage,
    message: `Manager (${proposal.managerModel}) signed off Sub-Agent ${proposal.subAgentId} (${proposal.repairModel}) patch (${patchKeys.join(', ')}) and resumed orchestration.`,
    detail: proposal.managerSignOff,
  });

  return {
    healed: true,
    patchedConfig: s.liveConfig,
    record: healRecord,
  };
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
