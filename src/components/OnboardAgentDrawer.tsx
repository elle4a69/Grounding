import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Compass,
  ExternalLink,
  Globe,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { VALID_ANALYSIS_MODELS } from '../lib/defaults.ts';
import { Aglc4LinkedText } from './Aglc4LinkedText.tsx';
import type { Aglc4ContextSource } from '../lib/aglc4Resolver.ts';
import type {
  AgentClientSnapshot,
  AgentDebriefReport,
  AgentFixAction,
  AnalysisModelId,
  ChatMessageRecord,
  ChatModelId,
  OrchestrationSessionView,
  SearchDepthMode,
  SearchRunConfig,
  SearchRunRecord,
} from '../types/search.ts';

interface OnboardAgentDrawerProps {
  isOpen: boolean;
  activeTab: 'monitor' | 'agent';
  onTabChange: (tab: 'monitor' | 'agent') => void;
  onClose: () => void;
  autoDebrief: boolean;
  onToggleAutoDebrief: (next: boolean) => void;
  latestDebrief: AgentDebriefReport | null;
  isDebriefing: boolean;
  debriefError: string | null;
  onRequestAuditNow: (focusPrompt?: string) => void;
  activeSession: OrchestrationSessionView | null;
  recentSessions: OrchestrationSessionView[];
  onSelectSession: (sessionId: string) => void;
  onPauseSession: (sessionId: string) => Promise<void>;
  onResumeSession: (sessionId: string) => Promise<void>;
  onAbortSession: (sessionId: string) => Promise<void>;
  onPatchSession: (
    sessionId: string,
    patch: Partial<SearchRunConfig>,
    note: string,
    resumeAfter: boolean
  ) => Promise<void>;
  onExecuteFixAction: (fix: AgentFixAction, applyToLiveSession?: boolean, resumeAfter?: boolean) => Promise<void>;
  buildSnapshot: () => AgentClientSnapshot;
  activeRun: SearchRunRecord | null;
  getAuthHeaders: () => Promise<Record<string, string>>;
  agentModel: ChatModelId;
  onChangeAgentModel: (m: ChatModelId) => void;
  repairSubAgentModel: ChatModelId;
  onChangeRepairSubAgentModel: (m: ChatModelId) => void;
  autoHealEnabled: boolean;
  onToggleAutoHealDefault: (next: boolean) => void;
  onUpdateSessionAutoHeal: (
    sessionId: string,
    enabled: boolean,
    managerModel?: ChatModelId,
    repairSubAgentModel?: ChatModelId
  ) => Promise<void>;
  enableWebSearch: boolean;
  onToggleWebSearch: (next: boolean) => void;
}

const MANAGER_MODELS: Array<{ id: ChatModelId; label: string }> = [
  { id: 'gemini-4-neon', label: 'gemini-4-neon (Manager · Default)' },
  { id: 'gemini-4-carbon', label: 'gemini-4-carbon (Deep Oversight)' },
  { id: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen (Balanced)' },
  { id: 'gemini-3.1-flash-lite', label: 'gemini-3.1-flash-lite (Fast)' },
];

const REPAIR_SUB_AGENT_MODELS: Array<{ id: ChatModelId; label: string }> = [
  { id: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen (Repair · Default)' },
  { id: 'gemini-3.1-flash-lite', label: 'gemini-3.1-flash-lite (Fast Repair)' },
  { id: 'gemini-4-neon', label: 'gemini-4-neon (Pro Repair)' },
  { id: 'gemini-4-carbon', label: 'gemini-4-carbon (Deep Repair)' },
];

const AGENT_SESSION_ID = 'onboard-agent-primary';

function isSafeExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0.0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function verdictStyle(verdict?: 'healthy' | 'needs_attention' | 'error'): {
  label: string;
  cls: string;
} {
  if (verdict === 'error') {
    return { label: 'Error Detected', cls: 'text-rose-700 dark:text-rose-400' };
  }
  if (verdict === 'needs_attention') {
    return { label: 'Needs Attention', cls: 'text-amber-700 dark:text-amber-400' };
  }
  return { label: 'Healthy', cls: 'text-emerald-700 dark:text-emerald-400' };
}

export const OnboardAgentDrawer: React.FC<OnboardAgentDrawerProps> = ({
  isOpen,
  activeTab,
  onTabChange,
  onClose,
  autoDebrief,
  onToggleAutoDebrief,
  latestDebrief,
  isDebriefing,
  debriefError,
  onRequestAuditNow,
  activeSession,
  recentSessions,
  onSelectSession,
  onPauseSession,
  onResumeSession,
  onAbortSession,
  onPatchSession,
  onExecuteFixAction,
  buildSnapshot,
  activeRun,
  getAuthHeaders,
  agentModel,
  onChangeAgentModel,
  repairSubAgentModel,
  onChangeRepairSubAgentModel,
  autoHealEnabled,
  onToggleAutoHealDefault,
  onUpdateSessionAutoHeal,
  enableWebSearch,
  onToggleWebSearch,
}) => {
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [question, setQuestion] = useState('');
  const [isAsking, setIsAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [appliedFixIds, setAppliedFixIds] = useState<Record<string, boolean>>({});
  const [busySessionAction, setBusySessionAction] = useState<string | null>(null);

  // Inline live hot-patch form state synced to the active orchestration session
  const [patchModel, setPatchModel] = useState<AnalysisModelId>('gemini-4-hydrogen');
  const [patchExtractionModel, setPatchExtractionModel] = useState<AnalysisModelId>('gemini-4-hydrogen');
  const [patchAuditingModel, setPatchAuditingModel] = useState<AnalysisModelId>('gemini-3.1-flash-lite');
  const [patchDepth, setPatchDepth] = useState<SearchDepthMode>('single');
  const [patchStrictDomains, setPatchStrictDomains] = useState<boolean>(true);
  const [patchStrictCitations, setPatchStrictCitations] = useState<boolean>(true);
  const [patchAllowedDomainsText, setPatchAllowedDomainsText] = useState<string>('');
  const [patchBlockedDomainsText, setPatchBlockedDomainsText] = useState<string>('');
  const [patchSystemInstruction, setPatchSystemInstruction] = useState<string>('');
  const [patchStages, setPatchStages] = useState({
    structuredExtraction: true,
    epistemicAudit: true,
    terminologyDiscovery: true,
    followUpGeneration: true,
  });
  const [patchNote, setPatchNote] = useState<string>('');
  const [patchFeedback, setPatchFeedback] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);

  // Sync hot-patch editor fields whenever the selected session ID or paused checkpoint changes
  useEffect(() => {
    if (!activeSession?.liveConfig) return;
    const cfg = activeSession.liveConfig;
    const baseModel: AnalysisModelId =
      cfg.model && cfg.model !== 'deep-research-preview-04-2026'
        ? (cfg.model as AnalysisModelId)
        : 'gemini-4-hydrogen';
    setPatchModel(baseModel);
    setPatchExtractionModel((cfg.extractionModel as AnalysisModelId) || baseModel);
    setPatchAuditingModel((cfg.auditingModel as AnalysisModelId) || baseModel);
    setPatchDepth(cfg.searchDepth === 'fanout' ? 'fanout' : 'single');
    setPatchStrictDomains(cfg.strictDomains ?? true);
    setPatchStrictCitations(cfg.strictCitations ?? true);
    setPatchAllowedDomainsText((cfg.allowedDomains || []).join(', '));
    setPatchBlockedDomainsText((cfg.blockedDomains || []).join(', '));
    setPatchSystemInstruction(cfg.systemInstruction || '');
    setPatchStages({
      structuredExtraction: cfg.stages?.structuredExtraction ?? true,
      epistemicAudit: cfg.stages?.epistemicAudit ?? true,
      terminologyDiscovery: cfg.stages?.terminologyDiscovery ?? true,
      followUpGeneration: cfg.stages?.followUpGeneration ?? true,
    });
    setPatchFeedback(null);
  }, [activeSession?.id, activeSession?.pauseCheckpointStage]);

  // Load persisted Onboard Agent Q&A history on mount
  useEffect(() => {
    let cancelled = false;
    async function loadAgentHistory() {
      try {
        const headers = await getAuthHeaders();
        const resp = await fetch(
          `/api/chat/history?sessionId=${encodeURIComponent(AGENT_SESSION_ID)}`,
          { headers }
        );
        if (!resp.ok) return;
        const data = await resp.json();
        if (!cancelled && Array.isArray(data.messages)) {
          setMessages(data.messages.slice(-20));
        }
      } catch {
        // non-fatal
      }
    }
    void loadAgentHistory();
    return () => {
      cancelled = true;
    };
  }, [getAuthHeaders]);

  useEffect(() => {
    if (isOpen && activeTab === 'agent') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isAsking, isOpen, activeTab]);

  const activeSourcesForLinks = useMemo<Aglc4ContextSource[]>(() => {
    if (!activeRun?.sources) return [];
    return activeRun.sources.map((s) => ({
      index: s.index,
      uri: s.uri,
      title: s.title,
      domain: s.domain,
      excerpt: s.urlVerification?.excerpt,
    }));
  }, [activeRun]);

  const isSessionLiveMutable =
    activeSession &&
    (activeSession.status === 'running' ||
      activeSession.status === 'pause_requested' ||
      activeSession.status === 'paused');

  const isSessionActive =
    activeSession &&
    (activeSession.status === 'running' ||
      activeSession.status === 'pause_requested' ||
      activeSession.status === 'paused' ||
      activeSession.status === 'auto_healing');

  const effectiveAutoHealEnabled = isSessionActive
    ? activeSession.autoHealEnabled
    : autoHealEnabled;
  const effectiveManagerModel = isSessionActive ? activeSession.managerModel : agentModel;
  const effectiveRepairModel = isSessionActive
    ? activeSession.repairSubAgentModel
    : repairSubAgentModel;

  const handleAskQuestion = async (overrideText?: string) => {
    const trimmed = (overrideText ?? question).trim();
    if (!trimmed || isAsking) return;

    setAskError(null);
    const userMsg: ChatMessageRecord = {
      id: `agent_u_${Date.now()}`,
      sessionId: AGENT_SESSION_ID,
      role: 'user',
      model: agentModel,
      systemInstruction: 'Onboard 20/20 Orchestration Agent',
      content: trimmed,
      createdAt: new Date().toISOString(),
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (!overrideText) setQuestion('');
    setIsAsking(true);

    try {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/agent/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          sessionId: AGENT_SESSION_ID,
          model: agentModel,
          enableGoogleSearch: enableWebSearch,
          snapshot: buildSnapshot(),
          history: messages.slice(-12).map((m) => ({ role: m.role, content: m.content })),
          message: trimmed,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Agent question failed.');
      }
      const replyMsg: ChatMessageRecord = {
        id: `agent_m_${Date.now()}`,
        sessionId: AGENT_SESSION_ID,
        role: 'model',
        model: data.model || agentModel,
        systemInstruction: 'Onboard 20/20 Orchestration Agent',
        content: data.reply || '',
        verdict: data.verdict,
        stageHighlights: data.stageHighlights || [],
        issues: data.issues || [],
        recommendedFixes: data.recommendedFixes || [],
        suggestedQuestions: data.suggestedQuestions || [],
        executedQueries: data.executedQueries || [],
        sources: data.sources || [],
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, replyMsg]);
    } catch (err: any) {
      setAskError(err?.message || 'Failed to query onboard agent.');
    } finally {
      setIsAsking(false);
    }
  };

  const handleClearThread = async () => {
    setMessages([]);
    setAskError(null);
    try {
      const headers = await getAuthHeaders();
      await fetch(`/api/chat/history/${encodeURIComponent(AGENT_SESSION_ID)}`, {
        method: 'DELETE',
        headers,
      });
    } catch {
      // ignore
    }
  };

  const handleSubmitHotPatch = async (resumeAfter: boolean) => {
    if (!activeSession) return;
    setBusySessionAction(resumeAfter ? 'patch_resume' : 'patch');
    setPatchFeedback(null);
    try {
      const allowedDomains = patchAllowedDomainsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const blockedDomains = patchBlockedDomainsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const patch: Partial<SearchRunConfig> = {
        model: patchModel,
        extractionModel: patchExtractionModel,
        auditingModel: patchAuditingModel,
        searchDepth: patchDepth,
        strictDomains: patchStrictDomains,
        strictCitations: patchStrictCitations,
        stages: patchStages,
        allowedDomains,
        blockedDomains,
        ...(patchSystemInstruction.trim() ? { systemInstruction: patchSystemInstruction } : {}),
      };

      await onPatchSession(
        activeSession.id,
        patch,
        patchNote.trim() || 'Operator live hot-patch from monitor',
        resumeAfter
      );
      setPatchNote('');
      setPatchFeedback(
        resumeAfter
          ? 'Hot-patch applied and orchestration resumed.'
          : 'Hot-patch applied to live session.'
      );
    } catch (err: any) {
      setPatchFeedback(err?.message || 'Failed to apply live patch.');
    } finally {
      setBusySessionAction(null);
    }
  };

  const renderFixCard = (fix: AgentFixAction) => {
    const isApplied = Boolean(appliedFixIds[fix.id]);
    const canHotPatchLive = Boolean(isSessionLiveMutable && fix.configPatch);

    return (
      <div
        key={fix.id}
        className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 leading-snug">
              {fix.title}
            </p>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 leading-relaxed">
              {fix.rationale}
            </p>
            {fix.impact && (
              <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-0.5">
                Impact: {fix.impact}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {canHotPatchLive ? (
            <>
              <button
                type="button"
                onClick={async () => {
                  await onExecuteFixAction(fix, true, false);
                  setAppliedFixIds((prev) => ({ ...prev, [fix.id]: true }));
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors whitespace-nowrap"
              >
                <Wrench className="w-3 h-3" />
                Hot-Patch Live Session
              </button>
              {activeSession?.status === 'paused' && (
                <button
                  type="button"
                  onClick={async () => {
                    await onExecuteFixAction(fix, true, true);
                    setAppliedFixIds((prev) => ({ ...prev, [fix.id]: true }));
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded transition-colors whitespace-nowrap"
                >
                  <Play className="w-3 h-3" />
                  Hot-Patch &amp; Go
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={async () => {
                await onExecuteFixAction(fix, false, false);
                setAppliedFixIds((prev) => ({ ...prev, [fix.id]: true }));
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded transition-colors whitespace-nowrap"
            >
              <Wrench className="w-3 h-3" />
              {fix.actionType === 'patch_and_rerun'
                ? 'Apply Fix & Rerun'
                : fix.actionType === 'run_followup'
                ? 'Run Follow-Up Search'
                : fix.actionType === 'navigate_view'
                ? `Open ${fix.targetView}`
                : 'Apply Config Patch'}
            </button>
          )}
          {isApplied && (
            <span className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400">
              Applied
            </span>
          )}
        </div>
      </div>
    );
  };

  if (!isOpen) return null;

  return (
    <aside className="w-full sm:w-[440px] shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950 flex flex-col h-full min-h-0">
      {/* Drawer Header */}
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 space-y-2.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-950 dark:text-white truncate">
              Onboard Manager &amp; Live Monitor
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              Non-coding oversight ({effectiveManagerModel}) · Sub-Agents ({effectiveRepairModel})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Onboard Manager"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white rounded transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Segmented Control: Live Monitor vs Manager Debrief & Ask */}
        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-md">
          <button
            type="button"
            onClick={() => onTabChange('monitor')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
              activeTab === 'monitor'
                ? 'bg-white dark:bg-slate-800 text-slate-950 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            Live Monitor
            {activeSession &&
              (activeSession.status === 'running' ||
                activeSession.status === 'paused' ||
                activeSession.status === 'pause_requested' ||
                activeSession.status === 'auto_healing') && (
                <span className="font-mono text-[10px] tabular-nums text-blue-600 dark:text-blue-400">
                  (
                  {activeSession.status === 'auto_healing'
                    ? 'Auto-Healing'
                    : activeSession.status === 'paused'
                    ? 'Paused'
                    : `${activeSession.progressPercent}%`}
                  )
                </span>
              )}
          </button>
          <button
            type="button"
            onClick={() => onTabChange('agent')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
              activeTab === 'agent'
                ? 'bg-white dark:bg-slate-800 text-slate-950 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Compass className="w-3.5 h-3.5" />
            Debrief &amp; Ask
          </button>
        </div>
      </div>

      {/* ================================================================= */}
      {/* TAB 1: LIVE ORCHESTRATION MONITOR (POLLING + PAUSE / PATCH / GO) */}
      {/* ================================================================= */}
      {activeTab === 'monitor' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Autonomous Manager -> Repair Sub-Agent Policy Bar */}
          <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={effectiveAutoHealEnabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    onToggleAutoHealDefault(next);
                    if (isSessionActive && activeSession) {
                      void onUpdateSessionAutoHeal(
                        activeSession.id,
                        next,
                        effectiveManagerModel,
                        effectiveRepairModel
                      );
                    }
                  }}
                  className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                />
                Autonomous Auto-Heal
              </label>
              <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {effectiveAutoHealEnabled ? 'Pause -> Dispatch -> Go' : 'Manual Only'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase tracking-wider font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                  Manager (Non-Coding)
                </label>
                <select
                  value={effectiveManagerModel}
                  onChange={(e) => {
                    const next = e.target.value as ChatModelId;
                    onChangeAgentModel(next);
                    if (isSessionActive && activeSession) {
                      void onUpdateSessionAutoHeal(
                        activeSession.id,
                        effectiveAutoHealEnabled,
                        next,
                        effectiveRepairModel
                      );
                    }
                  }}
                  className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                >
                  {MANAGER_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-wider font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                  Repair Sub-Agent
                </label>
                <select
                  value={effectiveRepairModel}
                  onChange={(e) => {
                    const next = e.target.value as ChatModelId;
                    onChangeRepairSubAgentModel(next);
                    if (isSessionActive && activeSession) {
                      void onUpdateSessionAutoHeal(
                        activeSession.id,
                        effectiveAutoHealEnabled,
                        effectiveManagerModel,
                        next
                      );
                    }
                  }}
                  className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                >
                  {REPAIR_SUB_AGENT_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* Session Picker */}
          {recentSessions.length > 0 && (
            <div className="space-y-1">
              <label
                htmlFor="orch-session-select"
                className="block text-[11px] font-medium text-slate-600 dark:text-slate-400"
              >
                Monitored Orchestration Session
              </label>
              <select
                id="orch-session-select"
                value={activeSession?.id || ''}
                onChange={(e) => onSelectSession(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
              >
                {recentSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    [{s.status}] {s.title.slice(0, 48)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {!activeSession ? (
            <div className="p-5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-center space-y-2">
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                No active orchestration yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                Start any Search Run or Standards Benchmark Suite. The non-coding Manager monitors live, auto-pauses on failures, dispatches Hydrogen Repair Sub-Agents to apply runtime patches, and resumes cleanly.
              </p>
              <button
                type="button"
                onClick={() => {
                  onTabChange('agent');
                  onRequestAuditNow();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Run 20/20 System Audit
              </button>
            </div>
          ) : (
            <>
              {/* Status Summary + Progress Bar + Controls */}
              <div className="p-3.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-slate-950 dark:text-white leading-snug">
                      {activeSession.title}
                    </p>
                    <p className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                      {activeSession.status === 'auto_healing'
                        ? `Auto-Healing (${activeSession.managerModel} -> ${activeSession.repairSubAgentModel}) at ${activeSession.pauseCheckpointStage || activeSession.currentStage}`
                        : activeSession.status === 'paused'
                        ? `Paused before ${activeSession.pauseCheckpointStage || activeSession.currentStage}`
                        : activeSession.status === 'pause_requested'
                        ? `Pausing after ${activeSession.currentStage}...`
                        : activeSession.currentStage}
                    </p>
                  </div>
                  <span
                    className={`text-xs font-semibold shrink-0 ${
                      activeSession.status === 'auto_healing'
                        ? 'text-indigo-700 dark:text-indigo-400'
                        : activeSession.status === 'paused' || activeSession.status === 'pause_requested'
                        ? 'text-amber-700 dark:text-amber-400'
                        : activeSession.status === 'completed'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : activeSession.status === 'failed' || activeSession.status === 'aborted'
                        ? 'text-rose-700 dark:text-rose-400'
                        : 'text-blue-700 dark:text-blue-400'
                    }`}
                  >
                    {activeSession.status === 'auto_healing'
                      ? 'Auto-Healing'
                      : activeSession.status === 'pause_requested'
                      ? 'Pausing...'
                      : activeSession.status.charAt(0).toUpperCase() + activeSession.status.slice(1)}
                  </span>
                </div>

                {/* Progress Bar */}
                <div className="space-y-1">
                  <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        activeSession.status === 'auto_healing'
                          ? 'bg-indigo-600 animate-pulse'
                          : activeSession.status === 'paused'
                          ? 'bg-amber-500'
                          : activeSession.status === 'failed' || activeSession.status === 'aborted'
                          ? 'bg-rose-500'
                          : activeSession.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-blue-600'
                      }`}
                      style={{ width: `${activeSession.progressPercent}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span>
                      {formatElapsed(activeSession.liveMetrics.elapsedMs)} ·{' '}
                      {activeSession.liveMetrics.executedQueriesCount} q ·{' '}
                      {activeSession.liveMetrics.sourcesCount} src
                      {activeSession.liveMetrics.totalCases
                        ? ` · ${activeSession.liveMetrics.completedCases || 0}/${activeSession.liveMetrics.totalCases} cases`
                        : ''}
                      {activeSession.autoHealAttempts > 0
                        ? ` · ${activeSession.autoHealAttempts}/${activeSession.maxAutoHealAttempts} heals`
                        : ''}
                    </span>
                    <span>{activeSession.progressPercent}%</span>
                  </div>
                </div>

                {/* Live Operator Buttons */}
                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100 dark:border-slate-800">
                  {activeSession.status === 'running' && (
                    <button
                      type="button"
                      disabled={busySessionAction !== null}
                      onClick={async () => {
                        setBusySessionAction('pause');
                        try {
                          await onPauseSession(activeSession.id);
                        } finally {
                          setBusySessionAction(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-900 dark:text-amber-200 bg-amber-100 dark:bg-amber-950/60 hover:bg-amber-200 dark:hover:bg-amber-900/60 border border-amber-300 dark:border-amber-800 rounded transition-colors whitespace-nowrap"
                    >
                      <Pause className="w-3.5 h-3.5" />
                      Pause at Checkpoint
                    </button>
                  )}

                  {(activeSession.status === 'paused' ||
                    activeSession.status === 'pause_requested') && (
                    <button
                      type="button"
                      disabled={busySessionAction !== null}
                      onClick={async () => {
                        setBusySessionAction('resume');
                        try {
                          await onResumeSession(activeSession.id);
                        } finally {
                          setBusySessionAction(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded transition-colors whitespace-nowrap"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {activeSession.status === 'paused' ? 'Resume (Go)' : 'Continue Without Pausing'}
                    </button>
                  )}

                  {isSessionActive && (
                    <button
                      type="button"
                      disabled={busySessionAction !== null}
                      onClick={async () => {
                        setBusySessionAction('abort');
                        try {
                          await onAbortSession(activeSession.id);
                        } finally {
                          setBusySessionAction(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded transition-colors whitespace-nowrap"
                    >
                      <Square className="w-3 h-3" />
                      Abort
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      onTabChange('agent');
                      onRequestAuditNow(
                        activeSession.status === 'paused'
                          ? `The orchestration "${activeSession.title}" is currently PAUSED before "${activeSession.pauseCheckpointStage}". Inspect what happened so far and recommend the best hot-patch before resuming.`
                          : undefined
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded transition-colors whitespace-nowrap ml-auto"
                  >
                    <Compass className="w-3.5 h-3.5" />
                    Ask Manager
                  </button>
                </div>

                {activeSession.error && (
                  <p className="text-xs text-rose-700 dark:text-rose-400 pt-1">
                    {activeSession.error}
                  </p>
                )}
              </div>

              {/* Active Repair Sub-Agent Dispatch Panel */}
              {activeSession.activeSubAgent && (
                <div className="p-3.5 rounded border border-indigo-300 dark:border-indigo-800 bg-indigo-50/60 dark:bg-indigo-950/30 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-indigo-900 dark:text-indigo-200 flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-600 dark:text-indigo-400" />
                      Active Repair Dispatch
                    </span>
                    <span className="text-[11px] font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                      {activeSession.activeSubAgent.status === 'briefing'
                        ? 'Manager Briefing'
                        : activeSession.activeSubAgent.status === 'verifying'
                        ? 'Manager Verifying'
                        : 'Sub-Agent Repairing'}
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-indigo-800 dark:text-indigo-300">
                    Manager: {activeSession.activeSubAgent.managerModel} (Non-Coding) -&gt; Sub-Agent{' '}
                    {activeSession.activeSubAgent.id} ({activeSession.activeSubAgent.repairModel})
                  </p>
                  <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                    <span className="font-semibold">Work Order:</span>{' '}
                    {activeSession.activeSubAgent.workOrder}
                  </p>
                </div>
              )}

              {/* On-The-Fly Maintenance / Hot-Patch Panel (Available while Paused or Running) */}
              {isSessionLiveMutable && (
                <div className="p-3.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-950 dark:text-white flex items-center gap-1.5">
                      <Wrench className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      Live Maintenance &amp; Hot-Patch
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      Patch models, domains, stage toggles, or instructions mid-orchestration—applied immediately at the current/next checkpoint.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Search / Next Model
                      </label>
                      <select
                        value={patchModel}
                        onChange={(e) => setPatchModel(e.target.value as AnalysisModelId)}
                        className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                      >
                        {VALID_ANALYSIS_MODELS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Depth
                      </label>
                      <select
                        value={patchDepth}
                        onChange={(e) => setPatchDepth(e.target.value as SearchDepthMode)}
                        className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                      >
                        <option value="single">single</option>
                        <option value="fanout">fanout (3x)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Extraction (2A)
                      </label>
                      <select
                        value={patchExtractionModel}
                        onChange={(e) => setPatchExtractionModel(e.target.value as AnalysisModelId)}
                        className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                      >
                        {VALID_ANALYSIS_MODELS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Auditing (2B–2D)
                      </label>
                      <select
                        value={patchAuditingModel}
                        onChange={(e) => setPatchAuditingModel(e.target.value as AnalysisModelId)}
                        className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                      >
                        {VALID_ANALYSIS_MODELS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[11px] text-slate-700 dark:text-slate-300">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={patchStrictDomains}
                        onChange={(e) => setPatchStrictDomains(e.target.checked)}
                        className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                      />
                      strictDomains
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={patchStrictCitations}
                        onChange={(e) => setPatchStrictCitations(e.target.checked)}
                        className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                      />
                      strictCitations
                    </label>
                    {activeSession.kind === 'search_run' && (
                      <>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={patchStages.structuredExtraction}
                            onChange={(e) =>
                              setPatchStages((p) => ({
                                ...p,
                                structuredExtraction: e.target.checked,
                              }))
                            }
                            className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                          />
                          2A
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={patchStages.epistemicAudit}
                            onChange={(e) =>
                              setPatchStages((p) => ({ ...p, epistemicAudit: e.target.checked }))
                            }
                            className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                          />
                          2B
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={patchStages.terminologyDiscovery}
                            onChange={(e) =>
                              setPatchStages((p) => ({
                                ...p,
                                terminologyDiscovery: e.target.checked,
                              }))
                            }
                            className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                          />
                          2C
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={patchStages.followUpGeneration}
                            onChange={(e) =>
                              setPatchStages((p) => ({
                                ...p,
                                followUpGeneration: e.target.checked,
                              }))
                            }
                            className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                          />
                          2D
                        </label>
                      </>
                    )}
                  </div>

                  {activeSession.kind === 'search_run' && (
                    <div className="space-y-2">
                      <div>
                        <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                          Blocked Domains (comma-separated, stripped before Stage 2 if strict)
                        </label>
                        <input
                          type="text"
                          value={patchBlockedDomainsText}
                          onChange={(e) => setPatchBlockedDomainsText(e.target.value)}
                          placeholder="wikipedia.org, reddit.com, quora.com"
                          className="w-full px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                          System Instruction Override
                        </label>
                        <textarea
                          rows={2}
                          value={patchSystemInstruction}
                          onChange={(e) => setPatchSystemInstruction(e.target.value)}
                          className="w-full px-2 py-1 text-[11px] bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                        />
                      </div>
                    </div>
                  )}

                  <input
                    type="text"
                    value={patchNote}
                    onChange={(e) => setPatchNote(e.target.value)}
                    placeholder="Patch note (e.g. 'Switch 2A to hydrogen & strip reddit.com')..."
                    className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
                  />

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busySessionAction !== null}
                      onClick={() => void handleSubmitHotPatch(false)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition-colors whitespace-nowrap"
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      Apply Hot-Patch
                    </button>
                    {activeSession.status === 'paused' && (
                      <button
                        type="button"
                        disabled={busySessionAction !== null}
                        onClick={() => void handleSubmitHotPatch(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded transition-colors whitespace-nowrap"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Patch &amp; Go
                      </button>
                    )}
                  </div>

                  {patchFeedback && (
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
                      {patchFeedback}
                    </p>
                  )}
                </div>
              )}

              {/* Stage Progress Timeline */}
              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Orchestration Stages
                </h3>
                <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70 border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-900">
                  {activeSession.stages.map((st) => (
                    <div key={st.stage} className="px-3 py-2 flex items-start justify-between gap-2">
                      <div className="min-w-0 flex items-start gap-2">
                        {st.status === 'completed' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        ) : st.status === 'paused' ? (
                          <Pause className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                        ) : st.status === 'failed' ? (
                          <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        ) : (
                          <Activity
                            className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                              st.status === 'running'
                                ? 'text-blue-600 dark:text-blue-400'
                                : 'text-slate-300 dark:text-slate-700'
                            }`}
                          />
                        )}
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                            {st.stage}
                          </p>
                          {st.summary && (
                            <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              {st.summary}
                            </p>
                          )}
                        </div>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                        {st.durationMs ? formatElapsed(st.durationMs) : st.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Autonomous Manager -> Sub-Agent Auto-Heal Interventions */}
              {activeSession.autoHealHistory && activeSession.autoHealHistory.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Auto-Heal Interventions ({activeSession.autoHealHistory.length})
                  </h3>
                  <div className="space-y-2">
                    {activeSession.autoHealHistory.map((h) => (
                      <div
                        key={h.id}
                        className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1.5 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            Heal #{h.attempt} · {h.stage}
                          </span>
                          <span
                            className={`font-mono tabular-nums font-semibold shrink-0 ${
                              h.outcome === 'healed_and_resumed'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : h.outcome === 'aborted'
                                ? 'text-rose-700 dark:text-rose-400'
                                : 'text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {h.outcome === 'healed_and_resumed'
                              ? 'Healed & Resumed'
                              : h.outcome === 'budget_exhausted'
                              ? 'Budget Exhausted'
                              : h.outcome === 'aborted'
                              ? 'Aborted'
                              : 'No Safe Patch'}{' '}
                            · {formatElapsed(h.durationMs)}
                          </span>
                        </div>
                        <p className="font-mono text-indigo-700 dark:text-indigo-400">
                          Manager: {h.managerModel} -&gt; Sub-Agent {h.subAgentId} ({h.repairModel})
                        </p>
                        <p className="text-slate-600 dark:text-slate-400">
                          <span className="font-semibold text-slate-700 dark:text-slate-300">
                            Incident:
                          </span>{' '}
                          {h.issueSummary}
                        </p>
                        <p className="text-slate-700 dark:text-slate-300 leading-snug">
                          <span className="font-semibold">Manager Work Order:</span>{' '}
                          {h.managerWorkOrder}
                        </p>
                        <p className="text-slate-700 dark:text-slate-300 leading-snug">
                          <span className="font-semibold">Sub-Agent Repair:</span>{' '}
                          {h.subAgentReport}
                          {h.patchKeys.length > 0 ? (
                            <span className="font-mono text-blue-700 dark:text-blue-400">
                              {' '}
                              [{h.patchKeys.join(', ')}]
                            </span>
                          ) : null}
                        </p>
                        <p className="text-emerald-700 dark:text-emerald-400 leading-snug">
                          <span className="font-semibold">Manager Sign-Off:</span>{' '}
                          {h.managerSignOff}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Applied Patches Audit Trail */}
              {activeSession.appliedPatches.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Applied In-Flight Patches ({activeSession.appliedPatches.length})
                  </h3>
                  <div className="space-y-1.5">
                    {activeSession.appliedPatches.map((p) => (
                      <div
                        key={p.id}
                        className="px-3 py-2 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-[11px]"
                      >
                        <p className="font-medium text-slate-800 dark:text-slate-200">{p.note}</p>
                        <p className="font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                          Keys: {p.patchKeys.join(', ')} ·{' '}
                          {new Date(p.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Live Event Stream */}
              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Live Orchestration Stream
                </h3>
                <div className="max-h-52 overflow-y-auto divide-y divide-slate-200/60 dark:divide-slate-800/60 border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-900">
                  {activeSession.events
                    .slice()
                    .reverse()
                    .map((ev) => (
                      <div key={ev.id} className="px-3 py-2 text-[11px] space-y-0.5">
                        <div className="flex items-center justify-between gap-2 font-mono text-slate-400">
                          <span
                            className={
                              ev.level === 'error'
                                ? 'text-rose-600 dark:text-rose-400 font-semibold'
                                : ev.level === 'heal'
                                ? 'text-indigo-600 dark:text-indigo-400 font-semibold'
                                : ev.level === 'checkpoint'
                                ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                : ev.level === 'patch'
                                ? 'text-blue-600 dark:text-blue-400 font-semibold'
                                : 'text-slate-500 dark:text-slate-400'
                            }
                          >
                            {ev.level === 'heal' ? `Auto-Heal · ${ev.stage}` : ev.stage}
                          </span>
                          <span className="tabular-nums">
                            {new Date(ev.timestamp).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })}
                          </span>
                        </div>
                        <p className="text-slate-700 dark:text-slate-300 leading-snug">
                          {ev.message}
                        </p>
                        {ev.detail && (
                          <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
                            {ev.detail}
                          </p>
                        )}
                      </div>
                    ))}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: POST-RUN DEBRIEF & INTERACTIVE 20/20 Q&A AGENT             */}
      {/* ================================================================= */}
      {activeTab === 'agent' && (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Compact Controls Bar */}
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 space-y-2 shrink-0">
            <div className="flex items-center gap-2">
              <select
                value={agentModel}
                onChange={(e) => onChangeAgentModel(e.target.value as ChatModelId)}
                aria-label="Onboard Manager Model"
                className="flex-1 min-w-0 px-2 py-1 text-[11px] font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100"
              >
                {MANAGER_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={isDebriefing}
                onClick={() => onRequestAuditNow()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3 h-3 ${isDebriefing ? 'animate-spin' : ''}`} />
                Audit Now
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoDebrief}
                    onChange={(e) => onToggleAutoDebrief(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                  />
                  Auto-debrief
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableWebSearch}
                    onChange={(e) => onToggleWebSearch(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-blue-600"
                  />
                  <Globe className="w-3 h-3" />
                  Web Search
                </label>
              </div>
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClearThread()}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-900 dark:hover:text-slate-200"
                >
                  <RotateCcw className="w-3 h-3" />
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Scrollable Debrief + Q&A Feed */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {isDebriefing && (
              <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-mono text-slate-600 dark:text-slate-300">
                Inspecting 20/20 system telemetry, docs, prompts &amp; live web grounding...
              </div>
            )}

            {debriefError && (
              <div className="p-3 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 text-xs text-rose-700 dark:text-rose-300">
                {debriefError}
              </div>
            )}

            {/* Latest Structured Post-Event Debrief */}
            {latestDebrief && (
              <section className="space-y-3 pb-4 border-b border-slate-200 dark:border-slate-800">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                    <span className={`font-semibold ${verdictStyle(latestDebrief.verdict).cls}`}>
                      {verdictStyle(latestDebrief.verdict).label}
                    </span>
                    <span className="text-slate-400 tabular-nums">
                      {latestDebrief.eventKind.replace('_', ' ')} ·{' '}
                      {new Date(latestDebrief.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <h3 className="text-sm font-semibold text-slate-950 dark:text-white leading-snug">
                    {latestDebrief.headline}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                    Vision: {latestDebrief.contextVision.activeView} ·{' '}
                    {latestDebrief.contextVision.recentRunsCount} runs ·{' '}
                    {latestDebrief.contextVision.recentBenchmarksCount} benchmarks · Docs &amp; Prompts
                    {latestDebrief.contextVision.webSearchEnabled ? ' · Web Search' : ''}
                  </p>
                </div>

                {/* Stage Highlights */}
                {latestDebrief.stageHighlights.length > 0 && (
                  <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70 border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-900">
                    {latestDebrief.stageHighlights.map((sh, i) => (
                      <div key={i} className="px-3 py-1.5 flex items-start justify-between gap-2 text-[11px]">
                        <span className="font-medium text-slate-800 dark:text-slate-200 shrink-0">
                          {sh.stage}
                        </span>
                        <span
                          className={`text-right ${
                            sh.status === 'error'
                              ? 'text-rose-700 dark:text-rose-400'
                              : sh.status === 'warn'
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {sh.summary}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Detected Issues */}
                {latestDebrief.issues.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      Detected Issues ({latestDebrief.issues.length})
                    </p>
                    {latestDebrief.issues.map((iss, i) => (
                      <div
                        key={i}
                        className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs space-y-0.5"
                      >
                        <div className="flex items-center gap-1.5 font-medium">
                          {iss.severity === 'critical' ? (
                            <ShieldAlert className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          )}
                          <span className="text-slate-900 dark:text-slate-100">{iss.title}</span>
                        </div>
                        <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                          <span className="font-mono text-slate-500">{iss.stage}:</span> {iss.detail}
                        </p>
                      </div>
                    ))}
                  </div>
                )}

                {/* Full Rundown Prose */}
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs leading-relaxed text-slate-800 dark:text-slate-200 whitespace-pre-wrap">
                  <Aglc4LinkedText
                    text={latestDebrief.rundownMarkdown}
                    sources={activeSourcesForLinks}
                  />
                </div>

                {/* Actionable Fix Options */}
                {latestDebrief.recommendedFixes.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      Recommended Fixes ({latestDebrief.recommendedFixes.length})
                    </p>
                    {latestDebrief.recommendedFixes.map(renderFixCard)}
                  </div>
                )}

                {/* Grounded Web Sources */}
                {latestDebrief.sources.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-[11px] font-mono text-slate-500">
                      Web verified{latestDebrief.executedQueries.length > 0 ? `: ${latestDebrief.executedQueries.join(' · ')}` : ''}
                    </p>
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      {latestDebrief.sources
                        .filter((s) => isSafeExternalUrl(s.uri))
                        .slice(0, 6)
                        .map((s, idx) => (
                          <a
                            key={idx}
                            href={s.uri}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] font-mono text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                          >
                            {s.title}
                            <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        ))}
                    </div>
                  </div>
                )}

                {/* Suggested Follow-Up Questions */}
                {latestDebrief.suggestedQuestions.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Ask the agent:
                    </p>
                    <div className="flex flex-col gap-1">
                      {latestDebrief.suggestedQuestions.map((sq, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => void handleAskQuestion(sq)}
                          className="text-left px-2.5 py-1.5 text-[11px] text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded transition-colors"
                        >
                          {sq}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Empty Prompt Starters when no debrief & no messages yet */}
            {!latestDebrief && messages.length === 0 && !isDebriefing && (
              <div className="space-y-3 py-2">
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Ask anything about your prompts, documentation, MCP/API payloads, active run, Standards scores, or live legal/technical facts on the web.
                </p>
                <div className="flex flex-col gap-1.5">
                  {[
                    'Give me a full 20/20 audit of my current console config, prompt, and schema.',
                    'How do I connect my external controller to /api/discover/legal and /mcp?',
                    'Review my recent Standards Benchmark scores and recommend fixes.',
                  ].map((starter, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => void handleAskQuestion(starter)}
                      className="text-left px-3 py-2 text-xs text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded transition-colors"
                    >
                      {starter}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Interactive Q&A Thread */}
            {messages.length > 0 && (
              <div className="space-y-3">
                {messages.map((msg) => (
                  <div key={msg.id} className="space-y-1.5">
                    <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
                      <span className="font-medium text-slate-600 dark:text-slate-300">
                        {msg.role === 'user' ? 'You' : msg.model}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {new Date(msg.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>

                    <div
                      className={`p-3 rounded border text-xs leading-relaxed whitespace-pre-wrap ${
                        msg.role === 'user'
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-blue-600 dark:border-blue-600'
                          : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      {msg.role === 'model' ? (
                        <Aglc4LinkedText text={msg.content} sources={activeSourcesForLinks} />
                      ) : (
                        msg.content
                      )}
                    </div>

                    {msg.recommendedFixes && msg.recommendedFixes.length > 0 && (
                      <div className="space-y-1.5">
                        {msg.recommendedFixes.map(renderFixCard)}
                      </div>
                    )}

                    {msg.sources && msg.sources.length > 0 && (
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {msg.sources
                          .filter((s) => isSafeExternalUrl(s.uri))
                          .slice(0, 5)
                          .map((s, idx) => (
                            <a
                              key={idx}
                              href={s.uri}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[11px] font-mono text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                            >
                              {s.title}
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {isAsking && (
              <p className="text-xs font-mono text-slate-500 dark:text-slate-400">
                {agentModel} analyzing system context &amp; searching web...
              </p>
            )}

            {askError && (
              <div className="p-2.5 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 text-xs text-rose-700 dark:text-rose-300">
                {askError}
              </div>
            )}

            <div ref={chatEndRef} />
          </div>

          {/* Ask Anything Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAskQuestion();
            }}
            className="p-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 flex items-end gap-2 shrink-0"
          >
            <textarea
              rows={2}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleAskQuestion();
                }
              }}
              placeholder="Ask about any run, error, doc, prompt, or search the web (Enter to send)..."
              className="flex-1 px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-blue-600 resize-none"
            />
            <button
              type="submit"
              disabled={isAsking || !question.trim()}
              className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded transition-colors whitespace-nowrap shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              Ask
            </button>
          </form>
        </div>
      )}
    </aside>
  );
};
