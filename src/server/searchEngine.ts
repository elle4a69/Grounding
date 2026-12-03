import crypto from 'crypto';
import { Type } from '@google/genai';
import { getGeminiClient, normalizeToGeminiSchema, resolveThinkingConfig } from './gemini.ts';
import {
  formatCustomToolCallAsQuery,
  runCustomApiFunctionCallingStage,
} from './customApiAdapter.ts';
import { DEFAULT_PIPELINE_STAGES, mergeSearchRunConfig } from '../lib/defaults.ts';
import {
  collectStringsFromUnknown,
  extractUniqueResolvedAglc4Citations,
  type Aglc4ContextSource,
} from '../lib/aglc4Resolver.ts';
import {
  checkpointOrchestration,
  OrchestrationAbortedError,
  recordOrchestrationEvent,
  triggerAutonomousAutoHeal,
  updateOrchestrationMetrics,
  updateOrchestrationStage,
} from './orchestrationMonitor.ts';
import type {
  AnalysisModelId,
  ClaimCitationMapping,
  CompactLlmEnvelope,
  CustomToolCallTrace,
  DiscoveryReport,
  EpistemicReport,
  GroundedSourceItem,
  GroundingIntegrityReport,
  LegalDiscoveryPayload,
  PipelineStageToggles,
  RawApiCallEnvelope,
  RecencyWindow,
  RecommendedSearchItem,
  ResolvedCitationRecord,
  RubricAuditItem,
  SearchDepthMode,
  SearchModelId,
  SearchRunConfig,
  SearchRunRecord,
  StageBenchmarkMetric,
  UrlVerificationResult,
} from '../types/search.ts';

export function resolveStageModels(config: SearchRunConfig): {
  searchModel: AnalysisModelId;
  extractionModel: AnalysisModelId;
  auditingModel: AnalysisModelId;
} {
  const searchModel: AnalysisModelId =
    config.model === 'deep-research-preview-04-2026' ? 'gemini-4-hydrogen' : config.model;
  const extractionModel: AnalysisModelId = config.extractionModel || searchModel;
  const auditingModel: AnalysisModelId = config.auditingModel || searchModel;
  return { searchModel, extractionModel, auditingModel };
}

export function resolveStageToggles(config: SearchRunConfig): PipelineStageToggles {
  return {
    structuredExtraction:
      config.stages?.structuredExtraction ?? DEFAULT_PIPELINE_STAGES.structuredExtraction,
    epistemicAudit: config.stages?.epistemicAudit ?? DEFAULT_PIPELINE_STAGES.epistemicAudit,
    terminologyDiscovery:
      config.stages?.terminologyDiscovery ?? DEFAULT_PIPELINE_STAGES.terminologyDiscovery,
    followUpGeneration:
      config.stages?.followUpGeneration ?? DEFAULT_PIPELINE_STAGES.followUpGeneration,
  };
}

export function computeConfigFingerprint(config: SearchRunConfig): string {
  const models = resolveStageModels(config);
  const stages = resolveStageToggles(config);
  const stable = JSON.stringify({
    toolName: config.toolName,
    prompt: config.prompt,
    systemInstruction: config.systemInstruction,
    model: config.model,
    extractionModel: models.extractionModel,
    auditingModel: models.auditingModel,
    stages,
    searchDepth: config.searchDepth,
    schemaStrategy: config.schemaStrategy,
    enableGoogleSearch: config.enableGoogleSearch,
    enableUrlContext: config.enableUrlContext,
    recencyWindow: config.recencyWindow,
    allowedDomains: [...(config.allowedDomains || [])].sort(),
    blockedDomains: [...(config.blockedDomains || [])].sort(),
    strictDomains: Boolean(config.strictDomains),
    strictCitations: config.strictCitations,
    rubricCriteria: config.rubricCriteria || [],
    responseSchema: config.responseSchema,
    customApi: config.customApi?.enabled
      ? {
          executionMode: config.customApi.executionMode,
          authMode: config.customApi.authMode || 'env',
          timeoutMs: config.customApi.timeoutMs || 30_000,
          queryGrammarNotes: config.customApi.queryGrammarNotes,
          tools: (config.customApi.tools || []).map((t) => ({
            name: t.name,
            method: t.method,
            path: t.path,
            parameters: t.parameters,
          })),
        }
      : null,
  });
  return crypto.createHash('sha256').update(stable).digest('hex').slice(0, 12);
}

export function interpolatePrompt(prompt: string, variables: Record<string, string>): string {
  return prompt.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = variables[key];
    return val !== undefined && val !== '' ? val : `{{${key}}}`;
  });
}

function extractDomain(uri: string, fallbackTitle?: string): string {
  try {
    const parsed = new URL(uri);
    const host = parsed.hostname.replace(/^www\./, '');
    if (host.includes('vertexaisearch.cloud.google.com') && fallbackTitle) {
      return fallbackTitle.replace(/^www\./, '').toLowerCase();
    }
    return host.toLowerCase();
  } catch {
    return (fallbackTitle || 'unknown').toLowerCase();
  }
}

function classifyDomainFilter(
  domain: string,
  allowedDomains: string[],
  blockedDomains: string[]
): 'allowed' | 'blocked' | 'neutral' {
  const normalized = domain.toLowerCase();
  const isBlocked = blockedDomains.some((d) => {
    const clean = d.trim().toLowerCase().replace(/^www\./, '');
    return clean && (normalized === clean || normalized.endsWith(`.${clean}`) || normalized.includes(clean));
  });
  if (isBlocked) return 'blocked';

  if (allowedDomains.length > 0) {
    const isAllowed = allowedDomains.some((d) => {
      const clean = d.trim().toLowerCase().replace(/^www\./, '');
      return clean && (normalized === clean || normalized.endsWith(`.${clean}`) || normalized.includes(clean));
    });
    return isAllowed ? 'allowed' : 'neutral';
  }
  return 'neutral';
}

function sanitizeDomainForSiteOp(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]
    .replace(/[^a-z0-9.-]/g, '');
}

function buildStrictSiteOperators(config: SearchRunConfig): {
  allowClause: string;
  blockClause: string;
  combined: string;
} {
  const allowed = (config.allowedDomains || [])
    .map(sanitizeDomainForSiteOp)
    .filter(Boolean)
    .slice(0, 12);
  const blocked = (config.blockedDomains || [])
    .map(sanitizeDomainForSiteOp)
    .filter(Boolean)
    .slice(0, 12);

  const allowClause =
    allowed.length === 1
      ? `site:${allowed[0]}`
      : allowed.length > 1
      ? `(${allowed.map((d) => `site:${d}`).join(' OR ')})`
      : '';
  const blockClause = blocked.map((d) => `-site:${d}`).join(' ');
  const combined = [allowClause, blockClause].filter(Boolean).join(' ').trim();
  return { allowClause, blockClause, combined };
}

function applyStrictDomainFilter(
  sources: GroundedSourceItem[],
  claimMappings: ClaimCitationMapping[],
  config: SearchRunConfig
): {
  sources: GroundedSourceItem[];
  claimMappings: ClaimCitationMapping[];
  strippedBlockedSourcesCount: number;
} {
  if (!config.strictDomains) {
    return { sources, claimMappings, strippedBlockedSourcesCount: 0 };
  }

  const keptSources: GroundedSourceItem[] = [];
  const oldToNewIndex = new Map<number, number>();
  let strippedBlockedSourcesCount = 0;

  for (const src of sources) {
    if (src.filterStatus === 'blocked') {
      strippedBlockedSourcesCount += 1;
      continue;
    }
    const nextIdx = keptSources.length;
    oldToNewIndex.set(src.index, nextIdx);
    keptSources.push({ ...src, index: nextIdx });
  }

  const remappedClaims = claimMappings.map((cm) => {
    const nextIndices = Array.from(
      new Set(
        cm.sourceIndices
          .map((oldIdx) => oldToNewIndex.get(oldIdx))
          .filter((v): v is number => v !== undefined)
      )
    );
    return {
      ...cm,
      sourceIndices: nextIndices,
      groundingStatus: nextIndices.length > 0 ? cm.groundingStatus : ('ungrounded' as const),
    };
  });

  return {
    sources: keptSources,
    claimMappings: remappedClaims,
    strippedBlockedSourcesCount,
  };
}

function resolveCitationsServerSide(params: {
  groundedAnswerText: string;
  structuredOutput: unknown;
  claimMappings: ClaimCitationMapping[];
  sources: GroundedSourceItem[];
  discoveries: DiscoveryReport;
}): ResolvedCitationRecord[] {
  const contextSources: Aglc4ContextSource[] = params.sources.map((s) => ({
    index: s.index,
    uri: s.uri,
    title: s.title,
    domain: s.domain,
  }));

  const entries: Array<{ text: string; preferredSourceIndices?: number[] }> = [];
  for (const cm of params.claimMappings) {
    if (cm.claimText) {
      entries.push({ text: cm.claimText, preferredSourceIndices: cm.sourceIndices });
    }
  }
  if (params.groundedAnswerText) {
    entries.push({ text: params.groundedAnswerText });
  }
  if (params.structuredOutput) {
    for (const str of collectStringsFromUnknown(params.structuredOutput)) {
      entries.push({ text: str });
    }
  }
  for (const ref of params.discoveries?.references || []) {
    const joined = [ref.title, ref.identifier, ref.context].filter(Boolean).join(' ');
    if (joined) entries.push({ text: joined });
  }

  const unique = extractUniqueResolvedAglc4Citations(entries, contextSources);
  return unique.map((c) => {
    const normDomain = (c.source?.domain || '').trim().toLowerCase().replace(/^www\./, '');
    return {
      kind: c.kind,
      raw: c.raw,
      normalized: c.normalized,
      ...(c.year ? { year: c.year } : {}),
      ...(c.courtOrSeries ? { courtOrSeries: c.courtOrSeries } : {}),
      ...(c.numberOrPage ? { numberOrPage: c.numberOrPage } : {}),
      ...(c.statuteTitle ? { statuteTitle: c.statuteTitle } : {}),
      ...(c.jurisdiction ? { jurisdiction: c.jurisdiction } : {}),
      ...(c.pinpoint ? { pinpoint: c.pinpoint } : {}),
      ...(c.precedingCaseHint ? { precedingCaseHint: c.precedingCaseHint } : {}),
      resolved: c.resolved,
      isOfficialDomain: c.isOfficialDomain,
      isGovAu: Boolean(c.resolved && (normDomain === 'gov.au' || normDomain.endsWith('.gov.au'))),
      isJadeIo: Boolean(c.resolved && (normDomain === 'jade.io' || normDomain.endsWith('.jade.io'))),
      matchScore: c.matchScore,
      ...(c.matchReason ? { matchReason: c.matchReason } : {}),
      ...(c.source
        ? {
            source: {
              index: c.source.index + 1,
              title: c.source.title,
              domain: c.source.domain,
              uri: c.source.uri,
            },
          }
        : {}),
    };
  });
}

function buildSearchDirectives(config: SearchRunConfig, resolvedPrompt: string): string {
  const parts: string[] = [];

  if (config.strictDomains && config.enableGoogleSearch) {
    const { allowClause, blockClause, combined } = buildStrictSiteOperators(config);
    if (combined) {
      parts.push(
        `CRITICAL GOOGLE SEARCH TOOL CONSTRAINT (strictDomains=true): Every googleSearch query you execute MUST literally include the operator string \`${combined}\` inside the search query itself.${
          allowClause ? ` Restrict results with ${allowClause}.` : ''
        }${
          blockClause ? ` Exclude blocked domains with ${blockClause}.` : ''
        }`
      );
      parts.push(`${resolvedPrompt}\n\nRequired search query operators to append verbatim to every search call: ${combined}`);
    } else {
      parts.push(resolvedPrompt);
    }
  } else {
    parts.push(resolvedPrompt);
  }

  if (config.recencyWindow && config.recencyWindow !== 'any') {
    const windowLabels: Record<string, string> = {
      '24h': 'the past 24 hours',
      '7d': 'the past 7 days',
      '30d': 'the past 30 days',
      '1y': 'the past 12 months',
    };
    parts.push(
      `Timeframe priority: prioritize authoritative sources published within ${
        windowLabels[config.recencyWindow] || config.recencyWindow
      }.`
    );
  }

  if (!config.strictDomains) {
    if (config.allowedDomains.length > 0) {
      parts.push(
        `Preferred/allowlisted source domains: ${config.allowedDomains.join(', ')}. Prioritize evidence from these domains when available.`
      );
    }
    if (config.blockedDomains.length > 0) {
      parts.push(
        `Excluded/blocklisted domains: DO NOT rely on claims from ${config.blockedDomains.join(', ')}.`
      );
    }
  }

  if (config.enableUrlContext && config.seedUrls.length > 0) {
    parts.push(
      `Deep-read and incorporate exact details from these reference URLs:\n${config.seedUrls
        .slice(0, 20)
        .map((u) => `- ${u}`)
        .join('\n')}`
    );
  }
  if (config.rubricCriteria.length > 0) {
    parts.push(
      `Consistency rubric requirements:\n${config.rubricCriteria
        .map((c, idx) => `${idx + 1}. ${c}`)
        .join('\n')}`
    );
  }

  return parts.join('\n\n');
}

interface ExtractedGrounding {
  executedQueries: string[];
  sources: GroundedSourceItem[];
  claimMappings: ClaimCitationMapping[];
  hasGroundingMetadata: boolean;
}

function extractGroundingFromResponse(
  rawResponse: any,
  config: SearchRunConfig,
  legLabel?: string,
  sourceOffset = 0
): ExtractedGrounding {
  const candidate = rawResponse?.candidates?.[0];
  const gm = candidate?.groundingMetadata;
  const urlCtxMeta = candidate?.urlContextMetadata;

  const executedQueries: string[] = Array.isArray(gm?.webSearchQueries)
    ? gm.webSearchQueries.map(String)
    : [];

  const rawChunks: any[] = Array.isArray(gm?.groundingChunks) ? gm.groundingChunks : [];
  const rawSupports: any[] = Array.isArray(gm?.groundingSupports) ? gm.groundingSupports : [];
  const rawUrlMeta: any[] = Array.isArray(urlCtxMeta?.urlMetadata) ? urlCtxMeta.urlMetadata : [];

  const supportCounts = new Map<number, number>();
  for (const sup of rawSupports) {
    const indices: number[] = Array.isArray(sup?.groundingChunkIndices)
      ? sup.groundingChunkIndices
      : [];
    for (const idx of indices) {
      supportCounts.set(idx, (supportCounts.get(idx) ?? 0) + 1);
    }
  }

  const sources: GroundedSourceItem[] = [];
  const seenUris = new Set<string>();
  rawChunks.forEach((chunk, idx) => {
    const uri = chunk?.web?.uri || chunk?.retrievedContext?.uri || '';
    const title =
      chunk?.web?.title || chunk?.retrievedContext?.title || uri || `Source ${sourceOffset + idx + 1}`;
    if (!uri) return;
    seenUris.add(String(uri));
    const domain = extractDomain(uri, title);
    sources.push({
      index: sourceOffset + idx,
      uri: String(uri),
      title: String(title),
      domain,
      filterStatus: classifyDomainFilter(domain, config.allowedDomains, config.blockedDomains),
      supportCount: supportCounts.get(idx) ?? 0,
      ...(legLabel ? { leg: legLabel } : {}),
    });
  });

  // Also capture successfully retrieved URL Context pages as sources if not already listed
  for (const um of rawUrlMeta) {
    const status = String(um?.urlRetrievalStatus || '');
    const uri = String(um?.retrievedUrl || '');
    if (!uri || seenUris.has(uri)) continue;
    if (status && !status.toUpperCase().includes('SUCCESS')) continue;
    seenUris.add(uri);
    const domain = extractDomain(uri, uri);
    sources.push({
      index: sourceOffset + sources.length,
      uri,
      title: uri,
      domain,
      filterStatus: classifyDomainFilter(domain, config.allowedDomains, config.blockedDomains),
      supportCount: 1,
      ...(legLabel ? { leg: legLabel } : { leg: 'url-context' }),
    });
  }

  const claimMappings: ClaimCitationMapping[] = [];
  rawSupports.forEach((sup, idx) => {
    const claimText = sup?.segment?.text?.trim();
    if (!claimText) return;
    const localIndices: number[] = Array.isArray(sup?.groundingChunkIndices)
      ? sup.groundingChunkIndices
      : [];
    const mappedIndices = localIndices.map((i) => i + sourceOffset);
    const confidenceScores: number[] = Array.isArray(sup?.confidenceScores)
      ? sup.confidenceScores.map(Number)
      : [];
    claimMappings.push({
      index: idx,
      claimText: String(claimText),
      startIndex: Number(sup?.segment?.startIndex ?? 0),
      endIndex: Number(sup?.segment?.endIndex ?? claimText.length),
      sourceIndices: mappedIndices,
      confidenceScores,
      groundingStatus: mappedIndices.length > 0 ? 'grounded' : 'ungrounded',
    });
  });

  const hasGroundingMetadata = Boolean(
    sources.length > 0 || executedQueries.length > 0 || rawSupports.length > 0
  );

  return { executedQueries, sources, claimMappings, hasGroundingMetadata };
}

function estimateTokens(value: unknown): number {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.max(1, Math.ceil(str.length / 4));
}

function extractUsageTokens(usage: any): {
  promptTokens: number;
  candidateTokens: number;
  totalTokens: number;
} {
  const promptTokens = Number(usage?.promptTokenCount ?? 0) || 0;
  const candidateTokens = Number(usage?.candidatesTokenCount ?? 0) || 0;
  const totalTokens = Number(usage?.totalTokenCount ?? promptTokens + candidateTokens) || 0;
  return { promptTokens, candidateTokens, totalTokens };
}

function buildCompactEnvelope(params: {
  config: SearchRunConfig;
  configFingerprint: string;
  createdAt: string;
  structuredData: unknown;
  epistemic: EpistemicReport;
  claimMappings: ClaimCitationMapping[];
  sources: GroundedSourceItem[];
  discoveries: DiscoveryReport;
  resolvedCitations: ResolvedCitationRecord[];
  recommendedSearches: RecommendedSearchItem[];
  groundingIntegrity: GroundingIntegrityReport;
  stageMetrics: StageBenchmarkMetric[];
}): CompactLlmEnvelope {
  const {
    config,
    configFingerprint,
    createdAt,
    structuredData,
    epistemic,
    claimMappings,
    sources,
    discoveries,
    resolvedCitations,
    recommendedSearches,
    groundingIntegrity,
    stageMetrics,
  } = params;

  const models = resolveStageModels(config);
  const filteredClaims = config.strictCitations
    ? claimMappings.filter((c) => c.groundingStatus !== 'ungrounded')
    : claimMappings;

  return {
    tool: config.toolName || 'gemini_grounded_search',
    configFingerprint,
    executedAt: createdAt,
    model: config.model,
    modelsUsed: {
      search: config.model === 'deep-research-preview-04-2026' ? config.model : models.searchModel,
      extraction: models.extractionModel,
      auditing: models.auditingModel,
    },
    groundingStatus: groundingIntegrity.status,
    ...(groundingIntegrity.failureReason
      ? { groundingFailureReason: groundingIntegrity.failureReason }
      : {}),
    searchDepth: config.searchDepth,
    strictCitations: config.strictCitations,
    structuredData,
    epistemic,
    verifiedClaims: filteredClaims.slice(0, 30).map((c) => ({
      claim: c.claimText,
      status: c.groundingStatus,
      sources: c.sourceIndices.map((i) => i + 1),
    })),
    sources: sources.map((s) => ({
      id: s.index + 1,
      title: s.title,
      domain: s.domain,
      url: s.uri,
      filterStatus: s.filterStatus,
    })),
    newTerminology: discoveries.terminology.map((t) => ({
      term: t.term,
      definition: t.definition,
    })),
    discoveries,
    resolvedCitations,
    nextToolCalls: recommendedSearches.map((r) => ({
      category: r.category,
      gapAddressed: r.gapAddressed,
      arguments: r.toolPayload,
    })),
    stageMetrics,
  };
}

function emptyDiscoveries(): DiscoveryReport {
  return { terminology: [], concepts: [], references: [] };
}

function defaultSkippedEpistemic(reason: string): EpistemicReport {
  return {
    confidence: 'low',
    confidenceRationale: reason,
    coverageGaps: [],
    conflicts: [],
    dataFreshness: {
      newestDate: 'Not evaluated',
      oldestDate: 'Not evaluated',
      summary: reason,
    },
  };
}

// =========================================================================
// Independent Modular Stage 2 Runners (2A Extraction, 2B Epistemic Audit,
// 2C Terminology Discovery, 2D Follow-Up Query Generation)
// =========================================================================

async function runStructuredExtractionStage(params: {
  config: SearchRunConfig;
  model: AnalysisModelId;
  resolvedPrompt: string;
  groundedAnswerText: string;
  sources: GroundedSourceItem[];
  executedQueriesCount: number;
}): Promise<{
  structuredOutput: unknown;
  rawApiCall: RawApiCallEnvelope;
  metric: StageBenchmarkMetric;
}> {
  const ai = getGeminiClient();
  const startedAt = Date.now();
  const normalizedUserSchema = normalizeToGeminiSchema(params.config.responseSchema);
  const structPrompt = [
    'Extract a strictly accurate JSON object conforming to the target schema using ONLY the grounded evidence below.',
    'Do not fabricate facts not present in the grounded evidence. If a required field lacks evidence, state "Unverified in retrieved sources" or an empty array.',
    `Original search prompt: ${params.resolvedPrompt}`,
    `Grounded evidence:\n${params.groundedAnswerText}`,
    `Sources:\n${params.sources
      .map((s) => `[${s.index + 1}] ${s.title} (${s.domain}) — ${s.uri}`)
      .join('\n')}`,
  ].join('\n\n');

  const structRequest = {
    model: params.model,
    contents: structPrompt,
    config: {
      systemInstruction:
        'You are a deterministic structured data extractor. Return strictly valid JSON adhering to the supplied responseSchema.',
      responseMimeType: 'application/json',
      responseSchema: normalizedUserSchema,
      ...(typeof params.config.seed === 'number' ? { seed: params.config.seed } : {}),
    },
  };

  const structResp = await ai.models.generateContent(structRequest as any);
  const durationMs = Date.now() - startedAt;
  const tokens = extractUsageTokens(structResp.usageMetadata);

  let structuredOutput: unknown;
  try {
    structuredOutput = JSON.parse((structResp.text ?? '{}').trim());
  } catch {
    structuredOutput = { rawText: structResp.text ?? '' };
  }

  return {
    structuredOutput,
    rawApiCall: {
      stage: 'Stage 2A — Structured JSON Extraction',
      model: params.model,
      durationMs,
      request: structRequest,
      response: JSON.parse(JSON.stringify(structResp)),
      usageMetadata: structResp.usageMetadata
        ? {
            promptTokenCount: tokens.promptTokens,
            candidatesTokenCount: tokens.candidateTokens,
            totalTokenCount: tokens.totalTokens,
          }
        : undefined,
    },
    metric: {
      stageId: 'stage_2a_extraction',
      stageLabel: 'Stage 2A — Structured Extraction',
      status: 'completed',
      model: params.model,
      durationMs,
      ...tokens,
      executedQueriesCount: params.executedQueriesCount,
      sourcesRetrievedCount: params.sources.length,
    },
  };
}

async function runEpistemicAuditStage(params: {
  config: SearchRunConfig;
  model: AnalysisModelId;
  resolvedPrompt: string;
  groundedAnswerText: string;
  executedQueries: string[];
  sources: GroundedSourceItem[];
}): Promise<{
  epistemic: EpistemicReport;
  rubricAudit: RubricAuditItem[];
  rawApiCall: RawApiCallEnvelope;
  metric: StageBenchmarkMetric;
}> {
  const ai = getGeminiClient();
  const startedAt = Date.now();
  const auditSchema = {
    type: Type.OBJECT,
    properties: {
      epistemic: {
        type: Type.OBJECT,
        properties: {
          confidence: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
          confidenceRationale: { type: Type.STRING },
          coverageGaps: { type: Type.ARRAY, items: { type: Type.STRING } },
          conflicts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                topic: { type: Type.STRING },
                sourceA: { type: Type.STRING },
                sourceB: { type: Type.STRING },
                summary: { type: Type.STRING },
              },
              required: ['topic', 'sourceA', 'sourceB', 'summary'],
            },
          },
          dataFreshness: {
            type: Type.OBJECT,
            properties: {
              newestDate: { type: Type.STRING },
              oldestDate: { type: Type.STRING },
              summary: { type: Type.STRING },
            },
            required: ['newestDate', 'oldestDate', 'summary'],
          },
        },
        required: ['confidence', 'confidenceRationale', 'coverageGaps', 'conflicts', 'dataFreshness'],
      },
      rubricAudit: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            criterion: { type: Type.STRING },
            status: { type: Type.STRING, enum: ['pass', 'partial', 'fail'] },
            note: { type: Type.STRING },
          },
          required: ['criterion', 'status', 'note'],
        },
      },
    },
    required: ['epistemic', 'rubricAudit'],
  };

  const auditPrompt = [
    'Audit the grounded search execution below for epistemic reliability and rubric compliance.',
    'Produce:',
    '1) An epistemic assessment: confidence level, explicit coverage gaps (what was NOT verified or missing), any conflicts between sources, and publication freshness window.',
    '2) Rubric compliance audit against each criterion listed below (or empty array if none specified).',
    `Original query: ${params.resolvedPrompt}`,
    `Executed queries: ${JSON.stringify(params.executedQueries)}`,
    `Rubric criteria: ${JSON.stringify(params.config.rubricCriteria)}`,
    `Sources:\n${params.sources
      .map((s) => `[${s.index + 1}] ${s.title} (${s.domain}) — ${s.uri}`)
      .join('\n')}`,
    `Grounded output:\n${params.groundedAnswerText}`,
  ].join('\n\n');

  const auditRequest = {
    model: params.model,
    contents: auditPrompt,
    config: {
      systemInstruction:
        'You are a precision epistemic quality auditor for LLM search tools. Return strictly valid JSON.',
      responseMimeType: 'application/json',
      responseSchema: auditSchema,
      ...(typeof params.config.seed === 'number' ? { seed: params.config.seed } : {}),
    },
  };

  const auditResp = await ai.models.generateContent(auditRequest as any);
  const durationMs = Date.now() - startedAt;
  const tokens = extractUsageTokens(auditResp.usageMetadata);

  let parsed: any = {};
  try {
    parsed = JSON.parse((auditResp.text ?? '{}').trim());
  } catch {
    parsed = {};
  }

  const epistemic: EpistemicReport = parsed.epistemic ?? {
    confidence: 'medium',
    confidenceRationale: 'Epistemic audit returned partial metadata.',
    coverageGaps: [],
    conflicts: [],
    dataFreshness: {
      newestDate: 'Unknown',
      oldestDate: 'Unknown',
      summary: 'Not specified in sources.',
    },
  };
  const rubricAudit: RubricAuditItem[] = Array.isArray(parsed.rubricAudit)
    ? parsed.rubricAudit
    : [];

  return {
    epistemic,
    rubricAudit,
    rawApiCall: {
      stage: 'Stage 2B — Epistemic & Rubric Auditing',
      model: params.model,
      durationMs,
      request: auditRequest,
      response: JSON.parse(JSON.stringify(auditResp)),
      usageMetadata: auditResp.usageMetadata
        ? {
            promptTokenCount: tokens.promptTokens,
            candidatesTokenCount: tokens.candidateTokens,
            totalTokenCount: tokens.totalTokens,
          }
        : undefined,
    },
    metric: {
      stageId: 'stage_2b_epistemic_audit',
      stageLabel: 'Stage 2B — Epistemic Auditing',
      status: 'completed',
      model: params.model,
      durationMs,
      ...tokens,
      executedQueriesCount: params.executedQueries.length,
      sourcesRetrievedCount: params.sources.length,
    },
  };
}

async function runTerminologyDiscoveryStage(params: {
  config: SearchRunConfig;
  model: AnalysisModelId;
  resolvedPrompt: string;
  groundedAnswerText: string;
  sources: GroundedSourceItem[];
  executedQueriesCount: number;
}): Promise<{
  discoveries: DiscoveryReport;
  rawApiCall: RawApiCallEnvelope;
  metric: StageBenchmarkMetric;
}> {
  const ai = getGeminiClient();
  const startedAt = Date.now();
  const discoverySchema = {
    type: Type.OBJECT,
    properties: {
      terminology: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            term: { type: Type.STRING },
            category: { type: Type.STRING },
            definition: { type: Type.STRING },
            sourceRef: { type: Type.STRING },
          },
          required: ['term', 'category', 'definition', 'sourceRef'],
        },
      },
      concepts: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            summary: { type: Type.STRING },
            relevance: { type: Type.STRING },
          },
          required: ['name', 'summary', 'relevance'],
        },
      },
      references: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            identifier: { type: Type.STRING },
            context: { type: Type.STRING },
          },
          required: ['title', 'identifier', 'context'],
        },
      },
    },
    required: ['terminology', 'concepts', 'references'],
  };

  const discoveryPrompt = [
    'Extract newly discovered specialized terminology, doctrinal/technical concepts, and specific external references (statutes, cases, papers, standards, specs, filings) surfaced strictly in the grounded evidence below.',
    `Original query: ${params.resolvedPrompt}`,
    `Sources:\n${params.sources
      .map((s) => `[${s.index + 1}] ${s.title} (${s.domain}) — ${s.uri}`)
      .join('\n')}`,
    `Grounded output:\n${params.groundedAnswerText}`,
  ].join('\n\n');

  const discoveryRequest = {
    model: params.model,
    contents: discoveryPrompt,
    config: {
      systemInstruction:
        'You extract domain terminology, concepts, and primary references strictly from retrieved research outputs. Return valid JSON.',
      responseMimeType: 'application/json',
      responseSchema: discoverySchema,
      ...(typeof params.config.seed === 'number' ? { seed: params.config.seed } : {}),
    },
  };

  const resp = await ai.models.generateContent(discoveryRequest as any);
  const durationMs = Date.now() - startedAt;
  const tokens = extractUsageTokens(resp.usageMetadata);

  let parsed: any = {};
  try {
    parsed = JSON.parse((resp.text ?? '{}').trim());
  } catch {
    parsed = {};
  }

  const discoveries: DiscoveryReport = {
    terminology: Array.isArray(parsed.terminology) ? parsed.terminology : [],
    concepts: Array.isArray(parsed.concepts) ? parsed.concepts : [],
    references: Array.isArray(parsed.references) ? parsed.references : [],
  };

  return {
    discoveries,
    rawApiCall: {
      stage: 'Stage 2C — Terminology & Reference Discovery',
      model: params.model,
      durationMs,
      request: discoveryRequest,
      response: JSON.parse(JSON.stringify(resp)),
      usageMetadata: resp.usageMetadata
        ? {
            promptTokenCount: tokens.promptTokens,
            candidatesTokenCount: tokens.candidateTokens,
            totalTokenCount: tokens.totalTokens,
          }
        : undefined,
    },
    metric: {
      stageId: 'stage_2c_terminology',
      stageLabel: 'Stage 2C — Terminology Discovery',
      status: 'completed',
      model: params.model,
      durationMs,
      ...tokens,
      executedQueriesCount: params.executedQueriesCount,
      sourcesRetrievedCount: params.sources.length,
    },
  };
}

async function runFollowUpGenerationStage(params: {
  config: SearchRunConfig;
  model: AnalysisModelId;
  resolvedPrompt: string;
  groundedAnswerText: string;
  executedQueries: string[];
  sources: GroundedSourceItem[];
}): Promise<{
  recommendedSearches: RecommendedSearchItem[];
  rawApiCall: RawApiCallEnvelope;
  metric: StageBenchmarkMetric;
}> {
  const ai = getGeminiClient();
  const startedAt = Date.now();
  const followUpSchema = {
    type: Type.OBJECT,
    properties: {
      recommendedSearches: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING },
            category: {
              type: Type.STRING,
              enum: ['narrowing', 'broadening', 'adversarial', 'terminology_pivot'],
            },
            rationale: { type: Type.STRING },
            gapAddressed: { type: Type.STRING },
            targetDomains: { type: Type.ARRAY, items: { type: Type.STRING } },
            recommendedDepth: { type: Type.STRING, enum: ['single', 'fanout'] },
            recommendedRecency: { type: Type.STRING, enum: ['any', '24h', '7d', '30d', '1y'] },
          },
          required: [
            'query',
            'category',
            'rationale',
            'gapAddressed',
            'targetDomains',
            'recommendedDepth',
            'recommendedRecency',
          ],
        },
      },
    },
    required: ['recommendedSearches'],
  };

  const followUpPrompt = [
    'Generate 4 to 6 high-leverage, machine-actionable follow-up search queries spanning narrowing, broadening, adversarial/counter-evidence verification, and newly discovered terminology pivots.',
    'Each recommendation must directly target an unverified gap, exception, or primary-source verification need.',
    `Original query: ${params.resolvedPrompt}`,
    `Executed queries: ${JSON.stringify(params.executedQueries)}`,
    `Sources:\n${params.sources
      .map((s) => `[${s.index + 1}] ${s.title} (${s.domain}) — ${s.uri}`)
      .join('\n')}`,
    `Grounded output:\n${params.groundedAnswerText}`,
  ].join('\n\n');

  const followUpRequest = {
    model: params.model,
    contents: followUpPrompt,
    config: {
      systemInstruction:
        'You are a precision search query strategist generating machine-callable follow-up searches. Return strictly valid JSON.',
      responseMimeType: 'application/json',
      responseSchema: followUpSchema,
      ...(typeof params.config.seed === 'number' ? { seed: params.config.seed } : {}),
    },
  };

  const resp = await ai.models.generateContent(followUpRequest as any);
  const durationMs = Date.now() - startedAt;
  const tokens = extractUsageTokens(resp.usageMetadata);

  let parsed: any = {};
  try {
    parsed = JSON.parse((resp.text ?? '{}').trim());
  } catch {
    parsed = {};
  }

  const recommendedSearches: RecommendedSearchItem[] = (
    Array.isArray(parsed.recommendedSearches) ? parsed.recommendedSearches : []
  ).map((item: any, idx: number) => ({
    id: `rec_${idx}_${crypto.randomBytes(3).toString('hex')}`,
    query: String(item.query || ''),
    category: item.category || 'narrowing',
    rationale: String(item.rationale || ''),
    gapAddressed: String(item.gapAddressed || ''),
    targetDomains: Array.isArray(item.targetDomains) ? item.targetDomains.map(String) : [],
    toolPayload: {
      query: String(item.query || ''),
      depth: item.recommendedDepth === 'fanout' ? 'fanout' : 'single',
      recencyWindow: item.recommendedRecency || params.config.recencyWindow || 'any',
      requiredDomains: Array.isArray(item.targetDomains) ? item.targetDomains.map(String) : [],
    },
  }));

  return {
    recommendedSearches,
    rawApiCall: {
      stage: 'Stage 2D — Follow-Up Query Generation',
      model: params.model,
      durationMs,
      request: followUpRequest,
      response: JSON.parse(JSON.stringify(resp)),
      usageMetadata: resp.usageMetadata
        ? {
            promptTokenCount: tokens.promptTokens,
            candidatesTokenCount: tokens.candidateTokens,
            totalTokenCount: tokens.totalTokens,
          }
        : undefined,
    },
    metric: {
      stageId: 'stage_2d_followups',
      stageLabel: 'Stage 2D — Follow-Up Generation',
      status: 'completed',
      model: params.model,
      durationMs,
      ...tokens,
      executedQueriesCount: params.executedQueries.length,
      sourcesRetrievedCount: params.sources.length,
    },
  };
}

/**
 * Runs enabled Stage 2 post-analysis steps independently in parallel, using the user's
 * independent extractionModel and auditingModel selections and respecting all 4 stage toggles.
 */
export async function runPostAnalysisStage(params: {
  config: SearchRunConfig;
  resolvedPrompt: string;
  groundedAnswerText: string;
  executedQueries: string[];
  sources: GroundedSourceItem[];
  existingStructuredOutput?: unknown;
}): Promise<{
  structuredOutput: unknown;
  epistemic: EpistemicReport;
  rubricAudit: RubricAuditItem[];
  discoveries: DiscoveryReport;
  recommendedSearches: RecommendedSearchItem[];
  rawApiCalls: RawApiCallEnvelope[];
  stageMetrics: StageBenchmarkMetric[];
}> {
  const { extractionModel, auditingModel } = resolveStageModels(params.config);
  const stages = resolveStageToggles(params.config);
  const rawApiCalls: RawApiCallEnvelope[] = [];
  const stageMetrics: StageBenchmarkMetric[] = [];

  // Stage 2A — Structured Extraction
  const pExtraction = (async () => {
    if (params.existingStructuredOutput !== undefined) {
      stageMetrics.push({
        stageId: 'stage_2a_extraction',
        stageLabel: 'Stage 2A — Structured Extraction',
        status: 'skipped',
        model: extractionModel,
        durationMs: 0,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        executedQueriesCount: params.executedQueries.length,
        sourcesRetrievedCount: params.sources.length,
        skipReason: 'Structured JSON produced natively in Stage 1',
      });
      return { structuredOutput: params.existingStructuredOutput };
    }
    if (!stages.structuredExtraction) {
      stageMetrics.push({
        stageId: 'stage_2a_extraction',
        stageLabel: 'Stage 2A — Structured Extraction',
        status: 'skipped',
        model: extractionModel,
        durationMs: 0,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        executedQueriesCount: params.executedQueries.length,
        sourcesRetrievedCount: params.sources.length,
        skipReason: 'Disabled by stage toggle',
      });
      return { structuredOutput: null };
    }
    const res = await runStructuredExtractionStage({
      config: params.config,
      model: extractionModel,
      resolvedPrompt: params.resolvedPrompt,
      groundedAnswerText: params.groundedAnswerText,
      sources: params.sources,
      executedQueriesCount: params.executedQueries.length,
    });
    rawApiCalls.push(res.rawApiCall);
    stageMetrics.push(res.metric);
    return { structuredOutput: res.structuredOutput };
  })();

  // Stage 2B — Epistemic Auditing
  const pEpistemic = (async () => {
    if (!stages.epistemicAudit) {
      stageMetrics.push({
        stageId: 'stage_2b_epistemic_audit',
        stageLabel: 'Stage 2B — Epistemic Auditing',
        status: 'skipped',
        model: auditingModel,
        durationMs: 0,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        executedQueriesCount: params.executedQueries.length,
        sourcesRetrievedCount: params.sources.length,
        skipReason: 'Disabled by stage toggle',
      });
      return {
        epistemic: defaultSkippedEpistemic('Epistemic auditing stage disabled by configuration.'),
        rubricAudit: [] as RubricAuditItem[],
      };
    }
    const res = await runEpistemicAuditStage({
      config: params.config,
      model: auditingModel,
      resolvedPrompt: params.resolvedPrompt,
      groundedAnswerText: params.groundedAnswerText,
      executedQueries: params.executedQueries,
      sources: params.sources,
    });
    rawApiCalls.push(res.rawApiCall);
    stageMetrics.push(res.metric);
    return { epistemic: res.epistemic, rubricAudit: res.rubricAudit };
  })();

  // Stage 2C — Terminology & Reference Discovery
  const pTerminology = (async () => {
    if (!stages.terminologyDiscovery) {
      stageMetrics.push({
        stageId: 'stage_2c_terminology',
        stageLabel: 'Stage 2C — Terminology Discovery',
        status: 'skipped',
        model: auditingModel,
        durationMs: 0,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        executedQueriesCount: params.executedQueries.length,
        sourcesRetrievedCount: params.sources.length,
        skipReason: 'Disabled by stage toggle',
      });
      return { discoveries: emptyDiscoveries() };
    }
    const res = await runTerminologyDiscoveryStage({
      config: params.config,
      model: auditingModel,
      resolvedPrompt: params.resolvedPrompt,
      groundedAnswerText: params.groundedAnswerText,
      sources: params.sources,
      executedQueriesCount: params.executedQueries.length,
    });
    rawApiCalls.push(res.rawApiCall);
    stageMetrics.push(res.metric);
    return { discoveries: res.discoveries };
  })();

  // Stage 2D — Follow-Up Query Generation
  const pFollowUps = (async () => {
    if (!stages.followUpGeneration) {
      stageMetrics.push({
        stageId: 'stage_2d_followups',
        stageLabel: 'Stage 2D — Follow-Up Generation',
        status: 'skipped',
        model: auditingModel,
        durationMs: 0,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        executedQueriesCount: params.executedQueries.length,
        sourcesRetrievedCount: params.sources.length,
        skipReason: 'Disabled by stage toggle',
      });
      return { recommendedSearches: [] as RecommendedSearchItem[] };
    }
    const res = await runFollowUpGenerationStage({
      config: params.config,
      model: auditingModel,
      resolvedPrompt: params.resolvedPrompt,
      groundedAnswerText: params.groundedAnswerText,
      executedQueries: params.executedQueries,
      sources: params.sources,
    });
    rawApiCalls.push(res.rawApiCall);
    stageMetrics.push(res.metric);
    return { recommendedSearches: res.recommendedSearches };
  })();

  const [extRes, epiRes, termRes, fuRes] = await Promise.all([
    pExtraction,
    pEpistemic,
    pTerminology,
    pFollowUps,
  ]);

  // Keep deterministic stage ordering in metrics & raw calls
  const order: Record<string, number> = {
    stage_2a_extraction: 1,
    stage_2b_epistemic_audit: 2,
    stage_2c_terminology: 3,
    stage_2d_followups: 4,
  };
  stageMetrics.sort((a, b) => (order[a.stageId] ?? 99) - (order[b.stageId] ?? 99));

  return {
    structuredOutput: extRes.structuredOutput,
    epistemic: epiRes.epistemic,
    rubricAudit: epiRes.rubricAudit,
    discoveries: termRes.discoveries,
    recommendedSearches: fuRes.recommendedSearches,
    rawApiCalls,
    stageMetrics,
  };
}

function buildFailFastStage2Metrics(
  config: SearchRunConfig,
  reason: string,
  executedQueriesCount: number,
  sourcesRetrievedCount: number
): StageBenchmarkMetric[] {
  const { extractionModel, auditingModel } = resolveStageModels(config);
  return [
    {
      stageId: 'stage_2a_extraction',
      stageLabel: 'Stage 2A — Structured Extraction',
      status: 'skipped_fail_fast',
      model: extractionModel,
      durationMs: 0,
      promptTokens: 0,
      candidateTokens: 0,
      totalTokens: 0,
      executedQueriesCount,
      sourcesRetrievedCount,
      skipReason: reason,
    },
    {
      stageId: 'stage_2b_epistemic_audit',
      stageLabel: 'Stage 2B — Epistemic Auditing',
      status: 'skipped_fail_fast',
      model: auditingModel,
      durationMs: 0,
      promptTokens: 0,
      candidateTokens: 0,
      totalTokens: 0,
      executedQueriesCount,
      sourcesRetrievedCount,
      skipReason: reason,
    },
    {
      stageId: 'stage_2c_terminology',
      stageLabel: 'Stage 2C — Terminology Discovery',
      status: 'skipped_fail_fast',
      model: auditingModel,
      durationMs: 0,
      promptTokens: 0,
      candidateTokens: 0,
      totalTokens: 0,
      executedQueriesCount,
      sourcesRetrievedCount,
      skipReason: reason,
    },
    {
      stageId: 'stage_2d_followups',
      stageLabel: 'Stage 2D — Follow-Up Generation',
      status: 'skipped_fail_fast',
      model: auditingModel,
      durationMs: 0,
      promptTokens: 0,
      candidateTokens: 0,
      totalTokens: 0,
      executedQueriesCount,
      sourcesRetrievedCount,
      skipReason: reason,
    },
  ];
}

function evaluateGroundingIntegrity(params: {
  config: SearchRunConfig;
  useCustomApiTools: boolean;
  customToolCalls: CustomToolCallTrace[];
  customApiRetrievalFailed: boolean;
  customApiFailureReason?: string;
  sources: GroundedSourceItem[];
  executedQueries: string[];
}): GroundingIntegrityReport {
  const {
    config,
    useCustomApiTools,
    customToolCalls,
    customApiRetrievalFailed,
    customApiFailureReason,
    sources,
    executedQueries,
  } = params;

  const liveCustomCalls = customToolCalls.filter((c) => c.executionMode === 'live');
  const customSucceeded = liveCustomCalls.filter((c) => !c.error && (c.httpStatus ?? 200) < 400).length;
  const customFailed = liveCustomCalls.length - customSucceeded;
  const httpErrors = liveCustomCalls
    .filter((c) => Boolean(c.error))
    .map((c) => ({
      toolName: c.toolName,
      path: `${c.resolvedMethod} ${c.resolvedPath}`,
      ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}),
      error: c.error || 'Unknown error',
    }));

  const webGroundingRequested = Boolean(config.enableGoogleSearch || config.enableUrlContext);
  const liveCustomRequested = Boolean(useCustomApiTools && config.customApi?.executionMode === 'live');
  const dryRunCustomRequested = Boolean(useCustomApiTools && config.customApi?.executionMode === 'dry-run');

  // 1. Live Custom API failure triggers fail-fast
  if (liveCustomRequested && customApiRetrievalFailed) {
    return {
      status: 'custom_api_failed',
      groundingRequired: true,
      sourcesRetrieved: sources.length,
      executedQueriesCount: executedQueries.length,
      customApiCallsAttempted: liveCustomCalls.length,
      customApiCallsSucceeded: customSucceeded,
      customApiCallsFailed: customFailed,
      failureReason:
        customApiFailureReason ||
        'Live custom API retrieval failed. Downstream extraction and auditing were halted (fail-fast).',
      ...(httpErrors.length > 0 ? { httpErrors } : {}),
    };
  }

  // 2. Live Custom API enabled (without web grounding) but Gemini emitted zero tool calls
  if (liveCustomRequested && !webGroundingRequested && liveCustomCalls.length === 0) {
    return {
      status: 'custom_api_failed',
      groundingRequired: true,
      sourcesRetrieved: sources.length,
      executedQueriesCount: executedQueries.length,
      customApiCallsAttempted: 0,
      customApiCallsSucceeded: 0,
      customApiCallsFailed: 0,
      failureReason:
        'Live Custom API mode was enabled, but zero API tool calls were executed and no external sources were retrieved. Unsupported model knowledge is withheld.',
    };
  }

  // 3. Web grounding enabled (Google Search / URL Context) but 0 sources returned (and no live custom API hits)
  if (webGroundingRequested && sources.length === 0 && customSucceeded === 0) {
    return {
      status: 'grounding_failed',
      groundingRequired: true,
      sourcesRetrieved: 0,
      executedQueriesCount: executedQueries.length,
      customApiCallsAttempted: liveCustomCalls.length,
      customApiCallsSucceeded: customSucceeded,
      customApiCallsFailed: customFailed,
      failureReason:
        'Grounding was enabled (Google Search / URL Context), but retrieval returned 0 sources and no grounding metadata. Unsupported model knowledge is withheld to preserve grounding integrity.',
    };
  }

  // 4. Dry-run custom API mode
  if (dryRunCustomRequested && !webGroundingRequested) {
    return {
      status: 'dry_run',
      groundingRequired: false,
      sourcesRetrieved: sources.length,
      executedQueriesCount: executedQueries.length,
      customApiCallsAttempted: customToolCalls.length,
      customApiCallsSucceeded: 0,
      customApiCallsFailed: 0,
    };
  }

  // 5. Neither grounding nor custom API enabled
  if (!webGroundingRequested && !useCustomApiTools) {
    return {
      status: 'ungrounded_mode',
      groundingRequired: false,
      sourcesRetrieved: sources.length,
      executedQueriesCount: executedQueries.length,
      customApiCallsAttempted: 0,
      customApiCallsSucceeded: 0,
      customApiCallsFailed: 0,
    };
  }

  return {
    status: 'grounded',
    groundingRequired: true,
    sourcesRetrieved: sources.length,
    executedQueriesCount: executedQueries.length,
    customApiCallsAttempted: liveCustomCalls.length,
    customApiCallsSucceeded: customSucceeded,
    customApiCallsFailed: customFailed,
    ...(httpErrors.length > 0 ? { httpErrors } : {}),
  };
}

export async function executeGroundedSearch(
  rawConfig: SearchRunConfig,
  options?: {
    parentRunId?: string | null;
    titleOverride?: string;
    orchestrationSessionId?: string;
    autoHealDepth?: number;
  }
): Promise<SearchRunRecord> {
  const orchId = options?.orchestrationSessionId;
  const autoHealDepth = options?.autoHealDepth || 0;
  const preStage1Patch = await checkpointOrchestration(orchId, 'Stage 1 — Grounded Retrieval');
  let config = mergeSearchRunConfig(
    preStage1Patch ? { ...rawConfig, ...preStage1Patch } : rawConfig
  );
  updateOrchestrationStage(orchId, 'Stage 1 — Grounded Retrieval', 'running');
  recordOrchestrationEvent(orchId, {
    level: 'info',
    stage: 'Stage 1 — Grounded Retrieval',
    message: `Executing ${config.searchDepth === 'fanout' ? '3x Fan-Out' : 'Single'} retrieval on ${config.model}${config.strictDomains ? ' (strictDomains ON)' : ''}${autoHealDepth > 0 ? ` [Auto-Heal Retry #${autoHealDepth}]` : ''}`,
  });

  const ai = getGeminiClient();
  const totalStart = Date.now();
  const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const createdAt = new Date().toISOString();
  const resolvedPrompt = interpolatePrompt(config.prompt, config.variables || {});
  const configFingerprint = computeConfigFingerprint(config);
  const { searchModel: effectiveModel } = resolveStageModels(config);

  const tools: Array<Record<string, unknown>> = [];
  if (config.enableGoogleSearch) tools.push({ googleSearch: {} });
  if (config.enableUrlContext) tools.push({ urlContext: {} });

  const thinkingConfig = resolveThinkingConfig(effectiveModel, config.thinkingLevel);
  const rawApiCalls: RawApiCallEnvelope[] = [];
  const stageMetrics: StageBenchmarkMetric[] = [];

  let groundedAnswerText = '';
  let executedQueries: string[] = [];
  let sources: GroundedSourceItem[] = [];
  let claimMappings: ClaimCitationMapping[] = [];
  let customToolCalls: CustomToolCallTrace[] = [];
  let customApiRetrievalFailed = false;
  let customApiFailureReason: string | undefined;
  let nativeStructuredOutput: unknown = undefined;
  let usageMetadata: SearchRunRecord['usageMetadata'] = undefined;

  const useCustomApiTools = Boolean(
    config.customApi?.enabled &&
      Array.isArray(config.customApi.tools) &&
      config.customApi.tools.length > 0
  );

  try {
  if (useCustomApiTools && config.customApi) {
    const stage1Start = Date.now();
    const directivePrompt = buildSearchDirectives(config, resolvedPrompt);
    const customStage = await runCustomApiFunctionCallingStage({
      config,
      effectiveModel,
      directivePrompt,
      customApi: config.customApi,
    });
    const stage1DurationMs = Date.now() - stage1Start;

    rawApiCalls.push(...customStage.rawApiCalls);
    customToolCalls = customStage.customToolCalls;
    customApiRetrievalFailed = customStage.retrievalFailed;
    customApiFailureReason = customStage.failureReason;
    usageMetadata = customStage.usageMetadata;

    const seenQueries = new Set<string>();
    for (const tc of customToolCalls) {
      const formatted = formatCustomToolCallAsQuery(tc);
      if (!seenQueries.has(formatted)) {
        seenQueries.add(formatted);
        executedQueries.push(formatted);
      }
    }

    const uriToIndex = new Map<string, number>();
    for (const respObj of customStage.groundingResponses) {
      const extracted = extractGroundingFromResponse(respObj, config, 'hybrid-tool-loop', 0);
      for (const q of extracted.executedQueries) {
        if (!seenQueries.has(q)) {
          seenQueries.add(q);
          executedQueries.push(q);
        }
      }
      const localToGlobal = new Map<number, number>();
      for (const src of extracted.sources) {
        if (uriToIndex.has(src.uri)) {
          const existingIdx = uriToIndex.get(src.uri)!;
          sources[existingIdx].supportCount += src.supportCount;
          localToGlobal.set(src.index, existingIdx);
        } else {
          const globalIdx = sources.length;
          uriToIndex.set(src.uri, globalIdx);
          sources.push({ ...src, index: globalIdx });
          localToGlobal.set(src.index, globalIdx);
        }
      }
      for (const cm of extracted.claimMappings) {
        const remapped = Array.from(
          new Set(
            cm.sourceIndices
              .map((idx) => localToGlobal.get(idx))
              .filter((v): v is number => v !== undefined)
          )
        );
        claimMappings.push({
          ...cm,
          index: claimMappings.length,
          sourceIndices: remapped,
          groundingStatus: remapped.length > 0 ? 'grounded' : 'ungrounded',
        });
      }
    }

    const toolTraceText = customToolCalls
      .map(
        (tc) =>
          `[Round ${tc.round}] ${tc.toolName} (${tc.executionMode.toUpperCase()} ${tc.resolvedMethod} ${tc.resolvedPath})\nArgs: ${JSON.stringify(tc.args)}\nResponse: ${JSON.stringify(tc.responsePreview).slice(0, 1200)}`
      )
      .join('\n\n');

    groundedAnswerText = [
      customStage.answerText,
      toolTraceText ? `\n\n### Custom API Tool Calls Executed\n${toolTraceText}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const s1Tokens = extractUsageTokens(customStage.usageMetadata);
    stageMetrics.push({
      stageId: 'stage_1_retrieval',
      stageLabel: 'Stage 1 — Custom API & Hybrid Retrieval',
      status: customApiRetrievalFailed ? 'failed' : 'completed',
      model: effectiveModel,
      durationMs: stage1DurationMs,
      ...s1Tokens,
      executedQueriesCount: executedQueries.length,
      sourcesRetrievedCount: sources.length,
      ...(customApiFailureReason ? { error: customApiFailureReason } : {}),
    });
  } else if (config.searchDepth === 'fanout') {
    // Stage 0: Fan-out decomposition uses the selected searchModel (no hidden Hydrogen invocation)
    const planStart = Date.now();
    const strictOps =
      config.strictDomains && config.enableGoogleSearch
        ? buildStrictSiteOperators(config).combined
        : '';
    const strictFanoutInstruction = strictOps
      ? `\n\nHARD DOMAIN FILTER (strictDomains=true): Every leg prompt MUST explicitly preserve these Google Search site: operators: ${strictOps}`
      : '';
    const fanoutPlanRequest = {
      model: effectiveModel,
      contents: `Decompose this search objective into exactly 3 distinct, non-redundant search prompts for parallel execution:
1) primary: direct factual investigation
2) authoritative_docs: official specs, primary reports, benchmarks, or regulatory documents
3) adversarial_check: counter-arguments, limitations, edge cases, or recent updates/corrections

Objective: ${resolvedPrompt}${strictFanoutInstruction}`,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            legs: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  legName: { type: Type.STRING },
                  prompt: { type: Type.STRING },
                },
                required: ['legName', 'prompt'],
              },
            },
          },
          required: ['legs'],
        },
      },
    };

    const planResp = await ai.models.generateContent(fanoutPlanRequest as any);
    const planDurationMs = Date.now() - planStart;
    const planTokens = extractUsageTokens(planResp.usageMetadata);

    rawApiCalls.push({
      stage: 'Stage 0 — Multi-Query Fan-Out Decomposition',
      model: effectiveModel,
      durationMs: planDurationMs,
      request: fanoutPlanRequest,
      response: JSON.parse(JSON.stringify(planResp)),
      usageMetadata: planResp.usageMetadata
        ? {
            promptTokenCount: planTokens.promptTokens,
            candidatesTokenCount: planTokens.candidateTokens,
            totalTokenCount: planTokens.totalTokens,
          }
        : undefined,
    });

    stageMetrics.push({
      stageId: 'stage_0_fanout_plan',
      stageLabel: 'Stage 0 — Fan-Out Decomposition',
      status: 'completed',
      model: effectiveModel,
      durationMs: planDurationMs,
      ...planTokens,
      executedQueriesCount: 0,
      sourcesRetrievedCount: 0,
    });

    let legs: Array<{ legName: string; prompt: string }> = [];
    try {
      const parsed = JSON.parse((planResp.text ?? '{}').trim());
      legs = Array.isArray(parsed.legs) ? parsed.legs.slice(0, 3) : [];
    } catch {
      legs = [];
    }
    if (legs.length === 0) {
      legs = [{ legName: 'primary', prompt: resolvedPrompt }];
    }

    const stage1Start = Date.now();
    const legResults = await Promise.all(
      legs.map(async (leg) => {
        const legStart = Date.now();
        const directivePrompt = buildSearchDirectives(config, leg.prompt);
        const reqPayload: Record<string, unknown> = {
          model: effectiveModel,
          contents: directivePrompt,
          config: {
            ...(config.systemInstruction ? { systemInstruction: config.systemInstruction } : {}),
            ...(tools.length > 0 ? { tools } : {}),
            ...(thinkingConfig ? { thinkingConfig } : {}),
            ...(typeof config.seed === 'number' ? { seed: config.seed } : {}),
          },
        };
        const resp = await ai.models.generateContent(reqPayload as any);
        return {
          legName: leg.legName,
          durationMs: Date.now() - legStart,
          request: reqPayload,
          response: JSON.parse(JSON.stringify(resp)),
          text: resp.text ?? '',
          usage: resp.usageMetadata,
        };
      })
    );
    const stage1DurationMs = Date.now() - stage1Start;

    const seenQueries = new Set<string>();
    const uriToIndex = new Map<string, number>();
    const combinedSections: string[] = [];
    let promptTokens = 0;
    let candidateTokens = 0;
    let totalTokens = 0;
    let hasUsage = false;

    for (const lr of legResults) {
      const legUsage = extractUsageTokens(lr.usage);
      rawApiCalls.push({
        stage: `Stage 1 (Fan-Out: ${lr.legName})`,
        model: effectiveModel,
        durationMs: lr.durationMs,
        request: lr.request,
        response: lr.response,
        usageMetadata: lr.usage
          ? {
              promptTokenCount: legUsage.promptTokens,
              candidatesTokenCount: legUsage.candidateTokens,
              totalTokenCount: legUsage.totalTokens,
            }
          : undefined,
      });

      combinedSections.push(`### ${lr.legName}\n${lr.text}`);
      const extracted = extractGroundingFromResponse(lr.response, config, lr.legName, 0);

      for (const q of extracted.executedQueries) {
        if (!seenQueries.has(q)) {
          seenQueries.add(q);
          executedQueries.push(q);
        }
      }

      const localToGlobal = new Map<number, number>();
      for (const src of extracted.sources) {
        if (uriToIndex.has(src.uri)) {
          const existingIdx = uriToIndex.get(src.uri)!;
          sources[existingIdx].supportCount += src.supportCount;
          localToGlobal.set(src.index, existingIdx);
        } else {
          const globalIdx = sources.length;
          uriToIndex.set(src.uri, globalIdx);
          sources.push({ ...src, index: globalIdx });
          localToGlobal.set(src.index, globalIdx);
        }
      }

      for (const cm of extracted.claimMappings) {
        const remapped = Array.from(
          new Set(
            cm.sourceIndices
              .map((idx) => localToGlobal.get(idx))
              .filter((v): v is number => v !== undefined)
          )
        );
        claimMappings.push({
          ...cm,
          index: claimMappings.length,
          sourceIndices: remapped,
          groundingStatus: remapped.length > 0 ? 'grounded' : 'ungrounded',
        });
      }

      if (lr.usage) {
        hasUsage = true;
        promptTokens += legUsage.promptTokens;
        candidateTokens += legUsage.candidateTokens;
        totalTokens += legUsage.totalTokens;
      }
    }

    if (hasUsage) {
      usageMetadata = {
        promptTokenCount: promptTokens,
        candidatesTokenCount: candidateTokens,
        totalTokenCount: totalTokens,
      };
    }

    stageMetrics.push({
      stageId: 'stage_1_retrieval',
      stageLabel: 'Stage 1 — 3x Fan-Out Grounded Search',
      status: 'completed',
      model: effectiveModel,
      durationMs: stage1DurationMs,
      promptTokens,
      candidateTokens,
      totalTokens,
      executedQueriesCount: executedQueries.length,
      sourcesRetrievedCount: sources.length,
    });

    groundedAnswerText = combinedSections.join('\n\n');
  } else {
    // Single-query grounded execution (Two-Stage OR Native Single-Call JSON+Search)
    const stage1Start = Date.now();
    const directivePrompt = buildSearchDirectives(config, resolvedPrompt);
    const stage1Config: Record<string, unknown> = {
      ...(config.systemInstruction ? { systemInstruction: config.systemInstruction } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(typeof config.seed === 'number' ? { seed: config.seed } : {}),
    };

    if (config.schemaStrategy === 'native') {
      stage1Config.responseMimeType = 'application/json';
      stage1Config.responseSchema = normalizeToGeminiSchema(config.responseSchema);
    }

    const stage1Request = {
      model: effectiveModel,
      contents: directivePrompt,
      config: stage1Config,
    };

    const stage1Resp = await ai.models.generateContent(stage1Request as any);
    const stage1DurationMs = Date.now() - stage1Start;
    const serializedResp = JSON.parse(JSON.stringify(stage1Resp));
    const s1Tokens = extractUsageTokens(stage1Resp.usageMetadata);

    rawApiCalls.push({
      stage:
        config.schemaStrategy === 'native'
          ? 'Stage 1 — Native Grounded Search + JSON Schema'
          : 'Stage 1 — Grounded Search & URL Context',
      model: effectiveModel,
      durationMs: stage1DurationMs,
      request: stage1Request,
      response: serializedResp,
      usageMetadata: stage1Resp.usageMetadata
        ? {
            promptTokenCount: s1Tokens.promptTokens,
            candidatesTokenCount: s1Tokens.candidateTokens,
            totalTokenCount: s1Tokens.totalTokens,
          }
        : undefined,
    });

    groundedAnswerText = stage1Resp.text ?? '';
    usageMetadata = stage1Resp.usageMetadata
      ? {
          promptTokenCount: s1Tokens.promptTokens,
          candidatesTokenCount: s1Tokens.candidateTokens,
          totalTokenCount: s1Tokens.totalTokens,
        }
      : undefined;

    const extracted = extractGroundingFromResponse(serializedResp, config);
    executedQueries = extracted.executedQueries;
    sources = extracted.sources;
    claimMappings = extracted.claimMappings;

    if (config.schemaStrategy === 'native') {
      try {
        nativeStructuredOutput = JSON.parse(groundedAnswerText.trim());
      } catch {
        nativeStructuredOutput = { rawText: groundedAnswerText };
      }
    }

    stageMetrics.push({
      stageId: 'stage_1_retrieval',
      stageLabel:
        config.schemaStrategy === 'native'
          ? 'Stage 1 — Native Grounded Search + JSON'
          : 'Stage 1 — Grounded Search & URL Context',
      status: 'completed',
      model: effectiveModel,
      durationMs: stage1DurationMs,
      ...s1Tokens,
      executedQueriesCount: executedQueries.length,
      sourcesRetrievedCount: sources.length,
    });
  }
  } catch (stage1Err: any) {
    if (stage1Err instanceof OrchestrationAbortedError) {
      throw stage1Err;
    }
    const errMsg = stage1Err?.message || String(stage1Err || 'Stage 1 execution error');
    if (orchId && autoHealDepth < 2) {
      const heal = await triggerAutonomousAutoHeal(orchId, {
        stage: 'Stage 1 — Grounded Retrieval',
        issueCode: 'stage1_runtime_error',
        issueSummary: `Stage 1 threw an error: ${errMsg.slice(0, 180)}`,
        errorDetail: errMsg,
        telemetry: {
          model: config.model,
          searchDepth: config.searchDepth,
          thinkingLevel: config.thinkingLevel,
          schemaStrategy: config.schemaStrategy,
        },
      });
      if (heal.healed && heal.patchedConfig) {
        return executeGroundedSearch(
          mergeSearchRunConfig({ ...config, ...heal.patchedConfig }),
          { ...options, autoHealDepth: autoHealDepth + 1 }
        );
      }
    }
    throw stage1Err;
  }

  // Enforce hard domain stripping when strictDomains=true BEFORE Grounding Integrity & Stage 2
  let strippedBlockedSourcesCount = 0;
  if (config.strictDomains) {
    const filtered = applyStrictDomainFilter(sources, claimMappings, config);
    sources = filtered.sources;
    claimMappings = filtered.claimMappings;
    strippedBlockedSourcesCount = filtered.strippedBlockedSourcesCount;
    const stage1Metric = stageMetrics.find((m) => m.stageId === 'stage_1_retrieval');
    if (stage1Metric) {
      stage1Metric.sourcesRetrievedCount = sources.length;
    }
  }

  // Evaluate Grounding Integrity & enforce Fail-Fast gate BEFORE invoking Stage 2
  const groundingIntegrity = evaluateGroundingIntegrity({
    config,
    useCustomApiTools,
    customToolCalls,
    customApiRetrievalFailed,
    customApiFailureReason,
    sources,
    executedQueries,
  });
  if (config.strictDomains) {
    groundingIntegrity.strictDomainsApplied = true;
    groundingIntegrity.strippedBlockedSourcesCount = strippedBlockedSourcesCount;
  }

  // Autonomous Auto-Heal on Stage 1 Zero Grounded Sources (pause -> diagnose -> patch -> resume & retry Stage 1)
  if (
    orchId &&
    autoHealDepth < 2 &&
    groundingIntegrity.status === 'grounding_failed'
  ) {
    const heal = await triggerAutonomousAutoHeal(orchId, {
      stage: 'Stage 1 — Grounded Retrieval',
      issueCode: 'stage1_zero_sources',
      issueSummary:
        groundingIntegrity.failureReason ||
        'Stage 1 returned 0 grounded sources; pausing to broaden retrieval parameters.',
      telemetry: {
        executedQueries,
        allowedDomains: config.allowedDomains,
        blockedDomains: config.blockedDomains,
        strictDomains: config.strictDomains,
        recencyWindow: config.recencyWindow,
        searchDepth: config.searchDepth,
        model: config.model,
      },
    });
    if (heal.healed && heal.patchedConfig) {
      return executeGroundedSearch(
        mergeSearchRunConfig({ ...config, ...heal.patchedConfig }),
        { ...options, autoHealDepth: autoHealDepth + 1 }
      );
    }
  }

  let structuredOutput: unknown = null;
  let epistemic: EpistemicReport;
  let rubricAudit: RubricAuditItem[] = [];
  let discoveries: DiscoveryReport = emptyDiscoveries();
  let recommendedSearches: RecommendedSearchItem[] = [];

  if (
    groundingIntegrity.status === 'grounding_failed' ||
    groundingIntegrity.status === 'custom_api_failed'
  ) {
    // Update Stage 1 metric to failed so benchmark telemetry reflects retrieval failure
    const stage1Metric = stageMetrics.find((m) => m.stageId === 'stage_1_retrieval');
    if (stage1Metric) {
      stage1Metric.status = 'failed';
      stage1Metric.error = groundingIntegrity.failureReason;
    }

    const reason =
      groundingIntegrity.failureReason ||
      'Grounding/retrieval failed; downstream models were not invoked.';

    // Never present unsupported model parametric knowledge as grounded research
    groundedAnswerText = `[${groundingIntegrity.status.toUpperCase()}] ${reason}`;
    structuredOutput = null;
    claimMappings = [];
    epistemic = {
      confidence: 'low',
      confidenceRationale: reason,
      coverageGaps: [reason],
      conflicts: [],
      dataFreshness: {
        newestDate: 'None',
        oldestDate: 'None',
        summary: 'No verified grounded sources retrieved.',
      },
    };
    rubricAudit = [];
    discoveries = emptyDiscoveries();
    recommendedSearches = [];
    stageMetrics.push(
      ...buildFailFastStage2Metrics(config, reason, executedQueries.length, sources.length)
    );
    updateOrchestrationStage(orchId, 'Stage 1 — Grounded Retrieval', 'failed', reason);
    updateOrchestrationMetrics(orchId, {
      executedQueriesCount: executedQueries.length,
      sourcesCount: sources.length,
      strippedBlockedCount: groundingIntegrity.strippedBlockedSourcesCount || 0,
    });
    recordOrchestrationEvent(orchId, {
      level: 'error',
      stage: 'Stage 1 — Grounded Retrieval',
      message: reason,
    });
  } else {
    updateOrchestrationStage(
      orchId,
      'Stage 1 — Grounded Retrieval',
      'completed',
      `${executedQueries.length} queries · ${sources.length} sources${
        groundingIntegrity.strippedBlockedSourcesCount
          ? ` (${groundingIntegrity.strippedBlockedSourcesCount} blocked stripped)`
          : ''
      }`
    );
    updateOrchestrationMetrics(orchId, {
      executedQueriesCount: executedQueries.length,
      sourcesCount: sources.length,
      strippedBlockedCount: groundingIntegrity.strippedBlockedSourcesCount || 0,
    });

    // Autonomous Auto-Heal for Blocked-Domain Leakage before Stage 2 runs
    const blockedLeaked = sources.filter((s) => s.filterStatus === 'blocked');
    if (orchId && blockedLeaked.length > 0 && !config.strictDomains) {
      const leakHeal = await triggerAutonomousAutoHeal(orchId, {
        stage: 'Stage 2 — Extraction, Audit & Discovery',
        issueCode: 'blocked_domain_leak',
        issueSummary: `${blockedLeaked.length} blocked-domain source(s) leaked into Stage 1 because strictDomains was disabled.`,
        telemetry: {
          blockedLeakedCount: blockedLeaked.length,
          leakedDomains: blockedLeaked.map((s) => s.domain),
          blockedDomains: config.blockedDomains,
        },
      });
      if (leakHeal.healed && leakHeal.patchedConfig) {
        config = mergeSearchRunConfig({ ...config, ...leakHeal.patchedConfig });
        if (config.strictDomains) {
          const filtered = applyStrictDomainFilter(sources, claimMappings, config);
          sources = filtered.sources;
          claimMappings = filtered.claimMappings;
          strippedBlockedSourcesCount += filtered.strippedBlockedSourcesCount;
          groundingIntegrity.strictDomainsApplied = true;
          groundingIntegrity.strippedBlockedSourcesCount = strippedBlockedSourcesCount;
          updateOrchestrationMetrics(orchId, {
            sourcesCount: sources.length,
            strippedBlockedCount: strippedBlockedSourcesCount,
          });
        }
      }
    }

    // Safe checkpoint between Stage 1 (Retrieval) and Stage 2 (Extraction / Audit / Discovery / Follow-Ups)
    const preStage2Patch = await checkpointOrchestration(
      orchId,
      'Stage 2 — Extraction, Audit & Discovery'
    );
    if (preStage2Patch) {
      config = mergeSearchRunConfig({ ...config, ...preStage2Patch });
      // Re-apply blocked domain stripping if operator hot-patched blockedDomains/strictDomains while paused!
      if (config.strictDomains && config.blockedDomains.length > 0) {
        const before = sources.length;
        sources = sources.filter(
          (s) => classifyDomainFilter(s.domain, config.allowedDomains, config.blockedDomains) !== 'blocked'
        );
        if (sources.length < before) {
          recordOrchestrationEvent(orchId, {
            level: 'patch',
            stage: 'Stage 2 — Extraction, Audit & Discovery',
            message: `Hot-patched strictDomains stripped ${before - sources.length} additional source(s) before Stage 2.`,
          });
        }
      }
    }

    updateOrchestrationStage(orchId, 'Stage 2 — Extraction, Audit & Discovery', 'running');
    let analysis: Awaited<ReturnType<typeof runPostAnalysisStage>>;
    try {
      analysis = await runPostAnalysisStage({
        config,
        resolvedPrompt,
        groundedAnswerText,
        executedQueries,
        sources,
        existingStructuredOutput: nativeStructuredOutput,
      });
    } catch (stage2Err: any) {
      if (stage2Err instanceof OrchestrationAbortedError) {
        throw stage2Err;
      }
      const errMsg = stage2Err?.message || String(stage2Err || 'Stage 2 post-analysis error');
      if (orchId) {
        const s2Heal = await triggerAutonomousAutoHeal(orchId, {
          stage: 'Stage 2 — Extraction, Audit & Discovery',
          issueCode: 'stage2_runtime_error',
          issueSummary: `Stage 2 post-analysis failed: ${errMsg.slice(0, 180)}`,
          errorDetail: errMsg,
          telemetry: {
            extractionModel: config.extractionModel,
            auditingModel: config.auditingModel,
            schemaStrategy: config.schemaStrategy,
          },
        });
        if (s2Heal.healed && s2Heal.patchedConfig) {
          config = mergeSearchRunConfig({ ...config, ...s2Heal.patchedConfig });
          analysis = await runPostAnalysisStage({
            config,
            resolvedPrompt,
            groundedAnswerText,
            executedQueries,
            sources,
            existingStructuredOutput: nativeStructuredOutput,
          });
        } else {
          throw stage2Err;
        }
      } else {
        throw stage2Err;
      }
    }

    rawApiCalls.push(...analysis.rawApiCalls);
    stageMetrics.push(...analysis.stageMetrics);
    structuredOutput = analysis.structuredOutput;
    epistemic = analysis.epistemic;
    rubricAudit = analysis.rubricAudit;
    discoveries = analysis.discoveries;
    recommendedSearches = analysis.recommendedSearches;
    updateOrchestrationStage(
      orchId,
      'Stage 2 — Extraction, Audit & Discovery',
      'completed',
      `${discoveries.terminology.length} terms · ${recommendedSearches.length} follow-ups`
    );
  }

  // Final checkpoint before AGLC4 resolution & compact envelope assembly
  const preFinalizePatch = await checkpointOrchestration(
    orchId,
    'Finalize — AGLC4 Citations & Envelope'
  );
  if (preFinalizePatch) {
    config = mergeSearchRunConfig({ ...config, ...preFinalizePatch });
  }
  updateOrchestrationStage(orchId, 'Finalize — AGLC4 Citations & Envelope', 'running');

  // Aggregate total token consumption across all executed stages
  const totalPromptTokens = stageMetrics.reduce((acc, m) => acc + m.promptTokens, 0);
  const totalCandidateTokens = stageMetrics.reduce((acc, m) => acc + m.candidateTokens, 0);
  const totalCombinedTokens = stageMetrics.reduce((acc, m) => acc + m.totalTokens, 0);
  if (totalCombinedTokens > 0) {
    usageMetadata = {
      promptTokenCount: totalPromptTokens,
      candidatesTokenCount: totalCandidateTokens,
      totalTokenCount: totalCombinedTokens,
    };
  }

  const resolvedCitations = resolveCitationsServerSide({
    groundedAnswerText,
    structuredOutput,
    claimMappings,
    sources,
    discoveries,
  });

  const llmEnvelope = buildCompactEnvelope({
    config,
    configFingerprint,
    createdAt,
    structuredData: structuredOutput,
    epistemic,
    claimMappings,
    sources,
    discoveries,
    recommendedSearches,
    groundingIntegrity,
    stageMetrics,
    resolvedCitations,
  });

  const compactLlmTokens = estimateTokens(llmEnvelope);
  const fullDebugTokens = estimateTokens(rawApiCalls);
  const savedPercent =
    fullDebugTokens > 0
      ? Math.max(0, Math.round(((fullDebugTokens - compactLlmTokens) / fullDebugTokens) * 100))
      : 0;

  return {
    id: runId,
    parentRunId: options?.parentRunId ?? null,
    title: options?.titleOverride || resolvedPrompt.slice(0, 72) || 'Untitled Search Run',
    createdAt,
    durationMs: Date.now() - totalStart,
    configFingerprint,
    config,
    resolvedPrompt,
    groundedAnswerText,
    structuredOutput,
    executedQueries,
    sources,
    claimMappings,
    epistemic,
    rubricAudit,
    discoveries,
    recommendedSearches,
    groundingIntegrity,
    stageMetrics,
    resolvedCitations,
    llmEnvelope,
    tokenEstimates: {
      compactLlmTokens,
      fullDebugTokens,
      savedPercent,
    },
    rawApiCalls,
    ...(customToolCalls.length > 0 ? { customToolCalls } : {}),
    usageMetadata,
  };
}

export async function runStageBenchmark(rawConfig: Partial<SearchRunConfig>) {
  const config = mergeSearchRunConfig(rawConfig);
  const run = await executeGroundedSearch(config, {
    titleOverride: `[Benchmark] ${config.model}: ${interpolatePrompt(
      config.prompt,
      config.variables || {}
    ).slice(0, 52)}`,
  });
  const modelsUsed = resolveStageModels(config);
  const stages = run.stageMetrics || [];

  return {
    runId: run.id,
    configFingerprint: run.configFingerprint,
    executedAt: run.createdAt,
    totalDurationMs: run.durationMs,
    modelsUsed,
    groundingIntegrity: run.groundingIntegrity,
    totals: {
      promptTokens: stages.reduce((acc, s) => acc + s.promptTokens, 0),
      candidateTokens: stages.reduce((acc, s) => acc + s.candidateTokens, 0),
      totalTokens: stages.reduce((acc, s) => acc + s.totalTokens, 0),
      executedQueriesCount: run.executedQueries.length,
      sourcesRetrievedCount: run.sources.length,
    },
    executedQueries: run.executedQueries,
    sources: run.sources.map((s) => ({
      index: s.index + 1,
      title: s.title,
      domain: s.domain,
      uri: s.uri,
      filterStatus: s.filterStatus,
    })),
    stages,
    tokenEstimates: run.tokenEstimates,
    run,
  };
}

export async function verifyClaimWithUrlContext(params: {
  url: string;
  claimText: string;
  contextQuery: string;
  model?: AnalysisModelId;
}): Promise<UrlVerificationResult> {
  const ai = getGeminiClient();
  const checkedAt = new Date().toISOString();
  const effectiveModel: AnalysisModelId = params.model || 'gemini-4-hydrogen';

  const request = {
    model: effectiveModel,
    contents: `Read the page at ${params.url} using URL Context and verify the following claim against the actual page content.

Claim to verify: "${params.claimText}"
Research context: "${params.contextQuery}"

Respond in concise plain text structured as:
STATUS: SUPPORTED | PARTIALLY_SUPPORTED | UNVERIFIED
VERDICT: One crisp sentence explaining whether the URL supports the claim.
EXCERPT: A short direct quote or factual paraphrase from the page (or "Not found on page").`,
    config: {
      tools: [{ urlContext: {} }],
    },
  };

  const response = await ai.models.generateContent(request as any);
  const text = (response.text ?? '').trim();

  let status: UrlVerificationResult['status'] = 'unverified';
  if (/STATUS:\s*PARTIALLY_SUPPORTED/i.test(text)) {
    status = 'partially_supported';
  } else if (/STATUS:\s*SUPPORTED/i.test(text)) {
    status = 'supported';
  }

  const verdictMatch = text.match(/VERDICT:\s*([\s\S]*?)(?:\nEXCERPT:|$)/i);
  const excerptMatch = text.match(/EXCERPT:\s*([\s\S]*)$/i);

  return {
    status,
    verdict: verdictMatch?.[1]?.trim() || text.slice(0, 220),
    excerpt: excerptMatch?.[1]?.trim() || 'No direct excerpt returned.',
    checkedAt,
    rawRequest: request,
    rawResponse: JSON.parse(JSON.stringify(response)),
  };
}

export async function buildRunFromDeepResearch(params: {
  interaction: any;
  config: SearchRunConfig;
  resolvedPrompt: string;
  durationMs: number;
  requestPayload: unknown;
}): Promise<SearchRunRecord> {
  const { interaction, resolvedPrompt, durationMs, requestPayload } = params;
  const config = mergeSearchRunConfig(params.config);
  const runId = `dr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const createdAt = new Date().toISOString();
  const configFingerprint = computeConfigFingerprint(config);

  let fullOutput = '';
  const executedQueries: string[] = [];
  let sources: GroundedSourceItem[] = [];
  const seenUrls = new Set<string>();
  const deepResearchSteps: Array<{ index: number; type: string; summary: string }> = [];

  const steps: any[] = Array.isArray(interaction?.steps) ? interaction.steps : [];
  steps.forEach((step, idx) => {
    if (step.type === 'model_output') {
      const texts = (Array.isArray(step.content) ? step.content : [])
        .filter((c: any) => c.type === 'text' && c.text)
        .map((c: any) => c.text);
      const joined = texts.join('\n');
      if (joined) {
        fullOutput += (fullOutput ? '\n\n' : '') + joined;
        deepResearchSteps.push({ index: idx, type: 'model_output', summary: joined.slice(0, 180) });
      }
    } else if (step.type === 'thought') {
      const summary = Array.isArray(step.summary)
        ? step.summary.map((c: any) => c.text || '').join('')
        : '';
      if (summary) {
        deepResearchSteps.push({ index: idx, type: 'thought', summary: summary.slice(0, 220) });
      }
    } else if (step.type === 'google_search_call') {
      const q =
        step?.arguments?.query ||
        step?.arguments?.queries?.join(', ') ||
        JSON.stringify(step?.arguments || '');
      if (q) {
        executedQueries.push(String(q));
        deepResearchSteps.push({ index: idx, type: 'google_search_call', summary: String(q) });
      }
    } else if (step.type === 'google_search_result') {
      const results = Array.isArray(step.result) ? step.result : [];
      for (const r of results) {
        const uri = r?.url || r?.uri || '';
        if (uri && !seenUrls.has(uri)) {
          seenUrls.add(uri);
          const domain = extractDomain(uri, r?.title);
          sources.push({
            index: sources.length,
            uri,
            title: r?.title || uri,
            domain,
            filterStatus: classifyDomainFilter(domain, config.allowedDomains, config.blockedDomains),
            supportCount: 1,
            leg: 'deep-research',
          });
        }
      }
    } else if (step.type === 'url_context_call') {
      const u = step?.arguments?.url || JSON.stringify(step?.arguments || '');
      deepResearchSteps.push({ index: idx, type: 'url_context_call', summary: String(u) });
    }
  });

  const mdLinkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdLinkRegex.exec(fullOutput)) !== null) {
    const [, title, uri] = match;
    if (!seenUrls.has(uri)) {
      seenUrls.add(uri);
      const domain = extractDomain(uri, title);
      sources.push({
        index: sources.length,
        uri,
        title,
        domain,
        filterStatus: classifyDomainFilter(domain, config.allowedDomains, config.blockedDomains),
        supportCount: 1,
        leg: 'deep-research',
      });
    }
  }

  let strippedBlockedSourcesCount = 0;
  if (config.strictDomains) {
    const filtered = applyStrictDomainFilter(sources, [], config);
    sources = filtered.sources;
    strippedBlockedSourcesCount = filtered.strippedBlockedSourcesCount;
  }

  const groundingIntegrity = evaluateGroundingIntegrity({
    config,
    useCustomApiTools: false,
    customToolCalls: [],
    customApiRetrievalFailed: false,
    sources,
    executedQueries,
  });
  if (config.strictDomains) {
    groundingIntegrity.strictDomainsApplied = true;
    groundingIntegrity.strippedBlockedSourcesCount = strippedBlockedSourcesCount;
  }

  const stageMetrics: StageBenchmarkMetric[] = [
    {
      stageId: 'stage_1_retrieval',
      stageLabel: 'Stage 1 — Deep Research Agent',
      status: groundingIntegrity.status === 'grounding_failed' ? 'failed' : 'completed',
      model: 'deep-research-preview-04-2026',
      durationMs,
      promptTokens: 0,
      candidateTokens: 0,
      totalTokens: 0,
      executedQueriesCount: executedQueries.length,
      sourcesRetrievedCount: sources.length,
      ...(groundingIntegrity.failureReason ? { error: groundingIntegrity.failureReason } : {}),
    },
  ];

  const rawApiCalls: RawApiCallEnvelope[] = [
    {
      stage: 'Deep Research Agent Interaction',
      model: 'deep-research-preview-04-2026',
      durationMs,
      request: requestPayload,
      response: JSON.parse(JSON.stringify(interaction)),
    },
  ];

  let structuredOutput: unknown = null;
  let epistemic: EpistemicReport;
  let rubricAudit: RubricAuditItem[] = [];
  let discoveries: DiscoveryReport = emptyDiscoveries();
  let recommendedSearches: RecommendedSearchItem[] = [];
  let claimMappings: ClaimCitationMapping[] = [];

  if (groundingIntegrity.status === 'grounding_failed') {
    const reason =
      groundingIntegrity.failureReason || 'Deep Research returned 0 grounded sources.';
    fullOutput = `[GROUNDING_FAILED] ${reason}`;
    epistemic = {
      confidence: 'low',
      confidenceRationale: reason,
      coverageGaps: [reason],
      conflicts: [],
      dataFreshness: { newestDate: 'None', oldestDate: 'None', summary: 'No sources retrieved.' },
    };
    stageMetrics.push(
      ...buildFailFastStage2Metrics(config, reason, executedQueries.length, sources.length)
    );
  } else {
    const analysis = await runPostAnalysisStage({
      config,
      resolvedPrompt,
      groundedAnswerText: fullOutput || 'No text output returned.',
      executedQueries,
      sources,
    });
    rawApiCalls.push(...analysis.rawApiCalls);
    stageMetrics.push(...analysis.stageMetrics);
    structuredOutput = analysis.structuredOutput;
    epistemic = analysis.epistemic;
    rubricAudit = analysis.rubricAudit;
    discoveries = analysis.discoveries;
    recommendedSearches = analysis.recommendedSearches;

    const paragraphs = fullOutput
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 35 && !p.startsWith('#'))
      .slice(0, 18);

    claimMappings = paragraphs.map((p, idx) => {
      const linkedIndices: number[] = [];
      sources.forEach((src) => {
        if (p.includes(src.uri) || p.includes(src.domain)) {
          linkedIndices.push(src.index);
        }
      });
      return {
        index: idx,
        claimText: p.slice(0, 320),
        startIndex: 0,
        endIndex: p.length,
        sourceIndices: linkedIndices,
        confidenceScores: [],
        groundingStatus: linkedIndices.length > 0 ? 'grounded' : 'ungrounded',
      };
    });
  }

  const resolvedCitations = resolveCitationsServerSide({
    groundedAnswerText: fullOutput,
    structuredOutput,
    claimMappings,
    sources,
    discoveries,
  });

  const llmEnvelope = buildCompactEnvelope({
    config,
    configFingerprint,
    createdAt,
    structuredData: structuredOutput,
    epistemic,
    claimMappings,
    sources,
    discoveries,
    recommendedSearches,
    groundingIntegrity,
    stageMetrics,
    resolvedCitations,
  });

  const compactLlmTokens = estimateTokens(llmEnvelope);
  const fullDebugTokens = estimateTokens(rawApiCalls);
  const savedPercent =
    fullDebugTokens > 0
      ? Math.max(0, Math.round(((fullDebugTokens - compactLlmTokens) / fullDebugTokens) * 100))
      : 0;

  return {
    id: runId,
    parentRunId: null,
    title: resolvedPrompt.slice(0, 72) || 'Deep Research Run',
    createdAt,
    durationMs,
    configFingerprint,
    config,
    resolvedPrompt,
    groundedAnswerText: fullOutput,
    structuredOutput,
    executedQueries,
    sources,
    claimMappings,
    epistemic,
    rubricAudit,
    discoveries,
    recommendedSearches,
    groundingIntegrity,
    stageMetrics,
    resolvedCitations,
    llmEnvelope,
    tokenEstimates: {
      compactLlmTokens,
      fullDebugTokens,
      savedPercent,
    },
    rawApiCalls,
    deepResearchSteps,
  };
}

// =========================================================================
// Stage-1 Legal Discovery Preset (POST /api/discover/legal)
// =========================================================================

const LEGAL_DISCOVERY_DEFAULT_BLOCKED_DOMAINS = [
  'austlii.edu.au',
  'reddit.com',
  'quora.com',
  'wikipedia.org',
];

const LEGAL_DISCOVERY_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    legalTerms: {
      type: 'array',
      items: { type: 'string' },
      description: 'Core legal terms of art, statutory phrases, and causes of action.',
    },
    searchPhrases: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exact quoted search phrases suitable for AustLII/Jade/legislation/AusLaw indexes.',
    },
    searchCombinations: {
      type: 'array',
      items: { type: 'string' },
      description: 'Boolean or multi-term search query combinations (AND/OR/phrase strings).',
    },
    alternativeTerminology: {
      type: 'array',
      items: { type: 'string' },
      description: 'Synonyms, older terminology, comparative or state-variant legal phrases.',
    },
    jurisdictions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Relevant jurisdictions (e.g. Commonwealth of Australia, NSW, VIC, QLD, HCA, FCA).',
    },
    legislation: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          act: { type: 'string', description: 'Exact statutory title and year (AGLC4).' },
          sections: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific sections, parts, or schedules (e.g. "s 18", "s 236").',
          },
        },
        required: ['act', 'sections'],
      },
      description: 'Applicable statutes and specific sections identified in grounded sources.',
    },
    statutoryLineage: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          currentAct: { type: 'string', description: 'Current statute title (e.g. "Competition and Consumer Act 2010 (Cth) sch 2").' },
          currentSections: { type: 'array', items: { type: 'string' } },
          predecessorAct: { type: 'string', description: 'Predecessor or uniform state-equivalent Act (e.g. "Trade Practices Act 1974 (Cth)").' },
          predecessorSections: { type: 'array', items: { type: 'string' } },
          relationship: { type: 'string', description: 'e.g. "replaced", "re-enacted", "uniform_state_equivalent", "amended".' },
        },
        required: ['currentAct', 'currentSections', 'predecessorAct', 'predecessorSections', 'relationship'],
      },
      description: 'Predecessor Acts/sections and cross-state uniform statutory equivalents so Stage-2 catches pre-reform authorities.',
    },
    doctrines: {
      type: 'array',
      items: { type: 'string' },
      description: 'Legal doctrines, equitable principles, tests, and elements.',
    },
    defencesAndExceptions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Statutory defences, safe harbours, exclusions, evidential onus rules, and exceptions.',
    },
    limitationPeriods: {
      type: 'array',
      items: { type: 'string' },
      description: 'Applicable statutory limitation periods and time bars (including statutory section).',
    },
    excludeTerms: {
      type: 'array',
      items: { type: 'string' },
      description: 'Noise terms, unrelated homonym doctrines, or foreign jurisdictions to exclude in Stage-2 queries.',
    },
    leadingAuthorities: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          caseName: { type: 'string', description: 'Case name (e.g. "Krakowski v Eurolynx Properties Ltd").' },
          neutralCitation: {
            type: 'string',
            description: 'Neutral or reported AGLC4 citation (e.g. "[1995] HCA 68" or "(1995) 183 CLR 563").',
          },
          courtLevel: {
            type: 'string',
            description: 'Court level abbreviation (e.g. "HCA", "FCAFC", "FCA", "NSWCA", "VSCA", "State Supreme").',
          },
          bindingStatus: {
            type: 'string',
            enum: ['binding', 'persuasive', 'unknown'],
            description: 'Whether this authority is binding or persuasive in the target jurisdiction.',
          },
        },
        required: ['caseName', 'neutralCitation', 'courtLevel', 'bindingStatus'],
      },
      description: 'Leading judicial authorities grounded in the retrieved sources. Never include fabricated or unverified cases.',
    },
    factuallyRelevantQueries: {
      type: 'array',
      items: { type: 'string' },
      description: 'Fact-pattern-specific search queries bridging the user facts to legal authorities.',
    },
    commentary: {
      type: 'array',
      items: { type: 'string' },
      description: 'Key doctrinal notes, statutory nuances, practitioner commentary, or judicial trends.',
    },
    coverageGaps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Missing primary authorities, non-existent/unverifiable citations, or unresolved jurisdictional questions.',
    },
  },
  required: [
    'legalTerms',
    'searchPhrases',
    'searchCombinations',
    'alternativeTerminology',
    'jurisdictions',
    'legislation',
    'statutoryLineage',
    'doctrines',
    'defencesAndExceptions',
    'limitationPeriods',
    'excludeTerms',
    'leadingAuthorities',
    'factuallyRelevantQueries',
    'commentary',
    'coverageGaps',
  ],
};

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

function inferCourtLevel(citation: string, fallback?: string): string {
  const cleanFallback = (fallback || '').trim();
  const c = citation.toUpperCase();
  if (/\bHCA\b|\bCLR\b/.test(c)) return 'HCA';
  if (/\bFCAFC\b/.test(c)) return 'FCAFC';
  if (/\bFCA\b|\bFCR\b/.test(c)) return 'FCA';
  if (/\bNSWCA\b/.test(c)) return 'NSWCA';
  if (/\bNSWSC\b/.test(c)) return 'NSWSC';
  if (/\bVSCA\b/.test(c)) return 'VSCA';
  if (/\bVSC\b/.test(c)) return 'VSC';
  if (/\bQCA\b/.test(c)) return 'QCA';
  if (/\bWASCA\b/.test(c)) return 'WASCA';
  return cleanFallback || 'Unknown';
}

function inferBindingStatus(
  courtLevel: string,
  rawStatus?: string
): 'binding' | 'persuasive' | 'unknown' {
  if (courtLevel === 'HCA') return 'binding';
  if (rawStatus === 'binding' || rawStatus === 'persuasive' || rawStatus === 'unknown') {
    return rawStatus;
  }
  if (courtLevel === 'FCAFC' || courtLevel === 'NSWCA' || courtLevel === 'VSCA' || courtLevel === 'QCA') {
    return 'binding';
  }
  if (courtLevel && courtLevel !== 'Unknown') return 'persuasive';
  return 'unknown';
}

function normalizeLegalDiscoveryPayload(
  structuredOutput: unknown,
  run: SearchRunRecord,
  fallbackJurisdiction?: string
): LegalDiscoveryPayload {
  const raw =
    structuredOutput && typeof structuredOutput === 'object' && !Array.isArray(structuredOutput)
      ? (structuredOutput as Record<string, unknown>)
      : {};

  const legalTerms = normalizeStringArray(raw.legalTerms);
  for (const t of run.discoveries?.terminology || []) {
    if (t.term && !legalTerms.some((x) => x.toLowerCase() === t.term.toLowerCase())) {
      legalTerms.push(t.term);
    }
  }

  const searchPhrases = normalizeStringArray(raw.searchPhrases);
  const searchCombinations = normalizeStringArray(raw.searchCombinations);
  const alternativeTerminology = normalizeStringArray(raw.alternativeTerminology);
  const jurisdictions = normalizeStringArray(raw.jurisdictions);
  if (jurisdictions.length === 0 && fallbackJurisdiction?.trim()) {
    jurisdictions.push(fallbackJurisdiction.trim());
  }

  const legislation: LegalDiscoveryPayload['legislation'] = Array.isArray(raw.legislation)
    ? raw.legislation
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as Record<string, unknown>;
          const act = String(rec.act ?? '').trim();
          if (!act) return null;
          return {
            act,
            sections: normalizeStringArray(rec.sections),
          };
        })
        .filter((v): v is { act: string; sections: string[] } => v !== null)
    : [];

  const statutoryLineage: LegalDiscoveryPayload['statutoryLineage'] = Array.isArray(
    raw.statutoryLineage
  )
    ? raw.statutoryLineage
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as Record<string, unknown>;
          const currentAct = String(rec.currentAct ?? '').trim();
          const predecessorAct = String(rec.predecessorAct ?? '').trim();
          if (!currentAct && !predecessorAct) return null;
          return {
            currentAct: currentAct || predecessorAct,
            currentSections: normalizeStringArray(rec.currentSections),
            predecessorAct: predecessorAct || currentAct,
            predecessorSections: normalizeStringArray(rec.predecessorSections),
            relationship: String(rec.relationship ?? 'replaced').trim() || 'replaced',
          };
        })
        .filter(
          (
            v
          ): v is {
            currentAct: string;
            currentSections: string[];
            predecessorAct: string;
            predecessorSections: string[];
            relationship: string;
          } => v !== null
        )
    : [];

  const doctrines = normalizeStringArray(raw.doctrines);
  const defencesAndExceptions = normalizeStringArray(raw.defencesAndExceptions);
  const limitationPeriods = normalizeStringArray(raw.limitationPeriods);
  const excludeTerms = normalizeStringArray(raw.excludeTerms);

  const resolvedList = run.resolvedCitations || [];
  const sourceBlob = (run.sources || [])
    .map((s) => `${s.title} ${s.uri} ${s.domain}`)
    .join('\n')
    .toLowerCase();

  const leadingAuthorities: LegalDiscoveryPayload['leadingAuthorities'] = Array.isArray(
    raw.leadingAuthorities
  )
    ? raw.leadingAuthorities
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as Record<string, unknown>;
          const caseName = String(rec.caseName ?? '').trim();
          const neutralCitation = String(rec.neutralCitation ?? '').trim();
          if (!caseName && !neutralCitation) return null;

          const normCite = neutralCitation.toLowerCase();
          const shortCaseToken = caseName.split(/\bv\.?\b/i)[0]?.trim().toLowerCase() || '';

          const matchedResolved = resolvedList.find(
            (rc) =>
              rc.resolved &&
              ((normCite && rc.normalized.toLowerCase().includes(normCite)) ||
                (normCite && normCite.includes(rc.normalized.toLowerCase())) ||
                (shortCaseToken.length >= 4 &&
                  (rc.precedingCaseHint || '').toLowerCase().includes(shortCaseToken)))
          );

          const matchedInSourceTitles =
            (normCite.length >= 6 && sourceBlob.includes(normCite)) ||
            (shortCaseToken.length >= 5 && sourceBlob.includes(shortCaseToken));

          const verifiedInSources = Boolean(matchedResolved || matchedInSourceTitles);
          const officialDomainVerified = Boolean(
            matchedResolved &&
              (matchedResolved.isGovAu || matchedResolved.isJadeIo || matchedResolved.isOfficialDomain)
          );

          const courtLevel = inferCourtLevel(neutralCitation, String(rec.courtLevel ?? ''));
          const bindingStatus = inferBindingStatus(courtLevel, String(rec.bindingStatus ?? ''));

          return {
            caseName: caseName || neutralCitation,
            neutralCitation,
            courtLevel,
            bindingStatus,
            verifiedInSources,
            officialDomainVerified,
          };
        })
        .filter((v): v is LegalDiscoveryPayload['leadingAuthorities'][number] => v !== null)
    : [];

  const factuallyRelevantQueries = normalizeStringArray(raw.factuallyRelevantQueries);
  const commentary = normalizeStringArray(raw.commentary);

  const coverageGaps = normalizeStringArray([
    ...(Array.isArray(raw.coverageGaps) ? raw.coverageGaps : []),
    ...(run.epistemic?.coverageGaps || []),
  ]);

  const nextToolCalls = Array.isArray(run.llmEnvelope?.nextToolCalls)
    ? run.llmEnvelope.nextToolCalls
    : [];

  return {
    legalTerms,
    searchPhrases,
    searchCombinations,
    alternativeTerminology,
    jurisdictions,
    legislation,
    statutoryLineage,
    doctrines,
    defencesAndExceptions,
    limitationPeriods,
    excludeTerms,
    leadingAuthorities,
    factuallyRelevantQueries,
    commentary,
    coverageGaps,
    nextToolCalls,
  };
}

export interface LegalDiscoveryParams {
  question: string;
  jurisdiction?: string;
  factSummary?: string;
  searchDepth?: SearchDepthMode;
  model?: SearchModelId;
  extractionModel?: AnalysisModelId;
  auditingModel?: AnalysisModelId;
  allowedDomains?: string[];
  blockedDomains?: string[];
  strictDomains?: boolean;
  recencyWindow?: RecencyWindow;
  thinkingLevel?: SearchRunConfig['thinkingLevel'];
}

export async function executeLegalDiscovery(params: LegalDiscoveryParams): Promise<{
  discovery: LegalDiscoveryPayload;
  run: SearchRunRecord;
}> {
  const question = params.question.trim();
  const jurisdiction = (params.jurisdiction || 'Australia (Commonwealth & State/Territory)').trim();
  const factSummary = (params.factSummary || '').trim();
  const searchDepth: SearchDepthMode = params.searchDepth === 'single' ? 'single' : 'fanout';

  const promptSections = [
    `Conduct Stage-1 legal terminology, statutory, doctrinal, and leading-authority discovery for the following legal research question.`,
    `Research Question: ${question}`,
    `Target Jurisdiction: ${jurisdiction}`,
    ...(factSummary ? [`Fact Summary / Context:\n${factSummary}`] : []),
    `Identify:
1. Authoritative primary legislation (exact AGLC4 Act titles and sections) AND statutory lineage (predecessor Acts/sections such as Trade Practices Act 1974 equivalents, or uniform state/territory equivalents).
2. Leading judicial authorities (case names, AGLC4 neutral or reported citations, courtLevel, and bindingStatus). IMPORTANT: If a queried case or statute cannot be verified in retrieved sources or does not exist, DO NOT include it in leadingAuthorities—explicitly flag it in coverageGaps and commentary.
3. Core legal doctrines, statutory defences and exceptions (including evidential onus reversals or safe harbours), and applicable limitation periods.
4. Exact search phrases, Boolean search combinations, alternative/historical terminology, factually relevant search queries, disambiguation excludeTerms (noise or unrelated homonym doctrines to filter out), authoritative commentary, and coverage gaps.`,
  ];

  const allowedDomains = Array.isArray(params.allowedDomains)
    ? params.allowedDomains.map(String).filter(Boolean)
    : [];
  const blockedDomains = Array.isArray(params.blockedDomains)
    ? params.blockedDomains.map(String).filter(Boolean)
    : LEGAL_DISCOVERY_DEFAULT_BLOCKED_DOMAINS;

  const config = mergeSearchRunConfig({
    toolName: 'discover_legal_terms',
    toolDescription:
      'Stage-1 legal discovery preset running grounded fan-out search + Stages 2A-2D to extract legal terms, statutory lineage, defences, limitation periods, exclude terms, leading authorities, coverage gaps, and follow-up tool calls.',
    prompt: promptSections.join('\n\n'),
    variables: {},
    systemInstruction:
      'You are an Australian and common-law legal research specialist conducting Stage-1 legal discovery. Ground every statute, section, neutral citation, statutory predecessor, defence, limitation period, doctrine, and search term strictly in retrieved authoritative sources. Prefer official government legislation portals (.gov.au), court websites (hcourt.gov.au, fedcourt.gov.au, supremecourt), and Jade (jade.io). Use exact AGLC4 citation formatting and NEVER fabricate or validate non-existent cases or Acts—if a queried citation or statute does not exist, clearly state so in commentary and coverageGaps.',
    model: params.model || 'gemini-3.1-flash-lite',
    extractionModel:
      params.extractionModel ||
      (params.model && params.model !== 'deep-research-preview-04-2026'
        ? (params.model as AnalysisModelId)
        : 'gemini-3.1-flash-lite'),
    auditingModel:
      params.auditingModel ||
      (params.model && params.model !== 'deep-research-preview-04-2026'
        ? (params.model as AnalysisModelId)
        : 'gemini-3.1-flash-lite'),
    stages: {
      structuredExtraction: true,
      epistemicAudit: true,
      terminologyDiscovery: true,
      followUpGeneration: true,
    },
    searchDepth,
    schemaStrategy: 'two-stage',
    enableGoogleSearch: true,
    enableUrlContext: false,
    seedUrls: [],
    thinkingLevel: params.thinkingLevel || 'auto',
    recencyWindow: params.recencyWindow || 'any',
    allowedDomains,
    blockedDomains,
    strictDomains: params.strictDomains ?? true,
    strictCitations: true,
    rubricCriteria: [
      'Every statutory Act title, predecessor Act, and section number must be grounded in retrieved sources.',
      'Every leading authority must include its case name, neutral/reported AGLC4 citation, court level, and binding status—never fabricate or validate non-existent cases.',
      'Capture statutory defences, limitation periods, and disambiguation exclude terms.',
      'Do not rely on blocked or low-authority crowd-sourced websites.',
    ],
    responseSchema: LEGAL_DISCOVERY_RESPONSE_SCHEMA,
  });

  const run = await executeGroundedSearch(config, {
    titleOverride: `[Legal Discovery] ${question.slice(0, 58)}`,
  });

  const discovery = normalizeLegalDiscoveryPayload(run.structuredOutput, run, jurisdiction);

  return { discovery, run };
}
