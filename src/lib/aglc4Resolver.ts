export type Aglc4CitationKind = 'neutral_case' | 'reported_case' | 'legislation';

export interface Aglc4ContextSource {
  index: number;
  uri: string;
  title: string;
  domain: string;
  excerpt?: string;
}

export interface Aglc4ParsedCitation {
  kind: Aglc4CitationKind;
  raw: string;
  normalized: string;
  start: number;
  end: number;
  year?: string;
  courtOrSeries?: string;
  numberOrPage?: string;
  statuteTitle?: string;
  jurisdiction?: string;
  pinpoint?: string;
  precedingCaseHint?: string;
}

export interface ResolvedAglc4Citation extends Aglc4ParsedCitation {
  resolved: boolean;
  source?: Aglc4ContextSource;
  matchScore: number;
  matchReason?: string;
  isOfficialDomain: boolean;
}

export type ResolvedAglc4Segment =
  | { type: 'text'; text: string }
  | { type: 'citation'; citation: ResolvedAglc4Citation };

const COURT_TO_OFFICIAL_DOMAINS: Record<string, string[]> = {
  HCA: ['hcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  HCATRANS: ['hcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  CLR: ['hcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  ALJR: ['hcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  FCA: ['fedcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  FCAFC: ['fedcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  FCR: ['fedcourt.gov.au', 'jade.io', 'austlii.edu.au'],
  FEDCFAMC1A: ['fcfcoa.gov.au', 'fedcourt.gov.au', 'jade.io'],
  FEDCFAMC1F: ['fcfcoa.gov.au', 'fedcourt.gov.au', 'jade.io'],
  FEDCFAMC2F: ['fcfcoa.gov.au', 'fedcourt.gov.au', 'jade.io'],
  FEDCFAMC2G: ['fcfcoa.gov.au', 'fedcourt.gov.au', 'jade.io'],
  NSWCA: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCCA: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWSC: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWDC: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWLC: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWLEC: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCATAP: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCATAD: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCATCD: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCATGD: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWCATOD: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  NSWLR: ['caselaw.nsw.gov.au', 'jade.io', 'austlii.edu.au'],
  VSCA: ['supremecourt.vic.gov.au', 'jade.io', 'austlii.edu.au'],
  VSC: ['supremecourt.vic.gov.au', 'jade.io', 'austlii.edu.au'],
  VR: ['supremecourt.vic.gov.au', 'jade.io', 'austlii.edu.au'],
  VCAT: ['vcat.vic.gov.au', 'jade.io', 'austlii.edu.au'],
  QCA: ['sclqld.org.au', 'courts.qld.gov.au', 'jade.io'],
  QSC: ['sclqld.org.au', 'courts.qld.gov.au', 'jade.io'],
  QDC: ['sclqld.org.au', 'courts.qld.gov.au', 'jade.io'],
  QCAT: ['sclqld.org.au', 'qcat.qld.gov.au', 'jade.io'],
  QDR: ['sclqld.org.au', 'jade.io'],
  WASCA: ['ecourts.justice.wa.gov.au', 'supremecourt.wa.gov.au', 'jade.io'],
  WASC: ['ecourts.justice.wa.gov.au', 'supremecourt.wa.gov.au', 'jade.io'],
  WAR: ['ecourts.justice.wa.gov.au', 'jade.io'],
  SASCA: ['courts.sa.gov.au', 'jade.io'],
  SASCFC: ['courts.sa.gov.au', 'jade.io'],
  SASC: ['courts.sa.gov.au', 'jade.io'],
  SASR: ['courts.sa.gov.au', 'jade.io'],
  ACTCA: ['courts.act.gov.au', 'jade.io'],
  ACTSC: ['courts.act.gov.au', 'jade.io'],
  TASFC: ['supremecourt.tas.gov.au', 'jade.io'],
  TASSC: ['supremecourt.tas.gov.au', 'jade.io'],
  NTCA: ['supremecourt.nt.gov.au', 'jade.io'],
  NTSC: ['supremecourt.nt.gov.au', 'jade.io'],
  FWC: ['fwc.gov.au', 'jade.io'],
  FWCFB: ['fwc.gov.au', 'jade.io'],
  FWA: ['fwc.gov.au', 'jade.io'],
  FWAFB: ['fwc.gov.au', 'jade.io'],
  AATA: ['art.gov.au', 'aat.gov.au', 'jade.io'],
  ARTA: ['art.gov.au', 'jade.io'],
};

const JURISDICTION_TO_LEGISLATION_DOMAINS: Record<string, string[]> = {
  CTH: ['legislation.gov.au', 'aph.gov.au', 'ato.gov.au', 'fairwork.gov.au', 'asic.gov.au', 'accc.gov.au'],
  NSW: ['legislation.nsw.gov.au', 'parliament.nsw.gov.au'],
  VIC: ['legislation.vic.gov.au', 'parliament.vic.gov.au'],
  QLD: ['legislation.qld.gov.au', 'parliament.qld.gov.au'],
  WA: ['legislation.wa.gov.au'],
  SA: ['legislation.sa.gov.au'],
  TAS: ['legislation.tas.gov.au'],
  ACT: ['legislation.act.gov.au'],
  NT: ['legislation.nt.gov.au'],
};

const ALL_OFFICIAL_LEGAL_DOMAINS = new Set<string>([
  'legislation.gov.au',
  'legislation.nsw.gov.au',
  'legislation.vic.gov.au',
  'legislation.qld.gov.au',
  'legislation.wa.gov.au',
  'legislation.sa.gov.au',
  'legislation.tas.gov.au',
  'legislation.act.gov.au',
  'legislation.nt.gov.au',
  'hcourt.gov.au',
  'fedcourt.gov.au',
  'fcfcoa.gov.au',
  'caselaw.nsw.gov.au',
  'sclqld.org.au',
  'fwc.gov.au',
  'fairwork.gov.au',
  'ato.gov.au',
  'aph.gov.au',
  'asic.gov.au',
  'accc.gov.au',
  'art.gov.au',
  'aat.gov.au',
  'jade.io',
  'austlii.edu.au',
  'courts.qld.gov.au',
  'supremecourt.vic.gov.au',
  'courts.sa.gov.au',
  'courts.act.gov.au',
  'supremecourt.wa.gov.au',
  'supremecourt.tas.gov.au',
  'supremecourt.nt.gov.au',
]);

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'act',
  'of',
  'to',
  'in',
  'on',
  'or',
  'an',
  'by',
  'at',
  'as',
  'with',
  'pty',
  'ltd',
  'limited',
  'inc',
  'co',
  'no',
  're',
  'ex',
  'parte',
  'australia',
  'australian',
  'commonwealth',
  'state',
  'minister',
  'commissioner',
  'chief',
  'executive',
  'corporation',
  'authority',
  'board',
  'rules',
  'regulations',
  'regulation',
  'ordinance',
  'code',
  'bill',
]);

const NEUTRAL_CASE_REGEX =
  /\[((?:19|20)\d{2})\]\s+(HCA|HCATrans|FCAFC|FCA|FedCFamC1A|FedCFamC1F|FedCFamC2F|FedCFamC2G|FamCAFC|FamCA|FCCA|FMCA|NSWCA|NSWCCA|NSWSC|NSWDC|NSWLC|NSWLEC|NSWCATAP|NSWCATAD|NSWCATCD|NSWCATGD|NSWCATOD|VSCA|VSC|VCC|VMC|VCAT|QCA|QSC|QDC|QMC|QCAT|QPEC|QIC|WASCA|WASC|WADC|WASAT|SASCA|SASCFC|SASC|SADC|SACAT|ACTCA|ACTSC|ACAT|TASFC|TASCCA|TASSC|TASCAT|NTCA|NTCCA|NTSC|NTCAT|FWC|FWCFB|FWA|FWAFB|AATA|ARTA|AAT|UKSC|UKPC|UKHL|EWCA\s+(?:Civ|Crim)|EWHC|NZSC|NZCA|NZHC)\s+(\d{1,5})(?:(?:,\s*|\s+)(\[\d{1,4}\](?:\s*[–-]\s*\[\d{1,4}\])?))?/g;

const REPORTED_CASE_REGEX =
  /(?:\(((?:18|19|20)\d{2})\)|\[((?:18|19|20)\d{2})\])\s+(?:(\d{1,3})\s+)?(CLR|FCR|ALR|ALJR|FLR|ACSR|ATPR|IPR|ALD|AAR|ATC|ATR|NSWLR|VR|Qd\s*R|WAR|SASR|Tas\s*R|ACTLR|ACTR|NTLR|NTR|LGERA|IR|FLC|Fam\s*LR|A\s*Crim\s*R|MVR|WLR|All\s*ER|QB|KB|AC|Ch|NZLR|SCR)\s+(\d{1,5})(?:,\s*(\d{1,5}(?:\s*[–-]\s*\d{1,5})?))?(?:\s*(\[\d{1,4}\](?:\s*[–-]\s*\[\d{1,4}\])?))?/g;

// AGLC4 r 3.1 / 3.4: Capitalized legislative title + Act/Regulations/Rules/Code/Ordinance/Bill + Year + (Jurisdiction) + optional pinpoint
const LEGISLATION_REGEX =
  /\b((?:[A-Z][A-Za-z0-9'’.-]*(?:\s+(?:of|and|the|for|to|in|on|or|a|[A-Z][A-Za-z0-9'’.-]*|\([A-Z][A-Za-z0-9\s,'’.-]{1,36}\))){0,8}\s+)?(?:Act|Regulations?|Rules?|Ordinance|Code|Bill))\s+((?:18|19|20)\d{2})\s*\((Cth|NSW|Vic|VIC|Qld|QLD|WA|SA|Tas|TAS|ACT|NT)\)(?:\s+((?:(?:sch|schedule|ch|chapter|pt|part|div|division|subdiv)\s+[0-9A-Za-z-]+(?:\s+|$)){0,2}(?:ss?|regs?|rr?|cll?|art|para|s\.)\s*[0-9]+[A-Za-z0-9-]*(?:\([0-9A-Za-z]+\))*(?:\s*[–-]\s*[0-9]+[A-Za-z0-9-]*(?:\([0-9A-Za-z]+\))*)?))?/g;

export function isSafeHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^www\./, '');
}

function domainMatchesList(domain: string, list: string[]): boolean {
  const norm = normalizeDomain(domain);
  return list.some((allowed) => norm === allowed || norm.endsWith(`.${allowed}`));
}

function isOfficialLegalDomain(domain: string): boolean {
  const norm = normalizeDomain(domain);
  for (const d of ALL_OFFICIAL_LEGAL_DOMAINS) {
    if (norm === d || norm.endsWith(`.${d}`)) return true;
  }
  return norm.endsWith('.gov.au');
}

function extractPrecedingCaseHint(text: string, citationStart: number): string | undefined {
  const windowStart = Math.max(0, citationStart - 110);
  const before = text.slice(windowStart, citationStart).trimEnd();
  // Match classic AGLC4 "Party A v Party B" immediately preceding a citation
  const vMatch = before.match(
    /([A-Z][A-Za-z0-9'’&.,\-\s]{1,55}\s+v\s+[A-Z][A-Za-z0-9'’&.,\-\s]{1,55})[\s,;]*$/
  );
  if (vMatch && vMatch[1]) {
    return vMatch[1].replace(/^[\s"'(*_]+|[\s"'()*,;_]+$/g, '').trim();
  }
  // Match "Re X" or "In the matter of X"
  const reMatch = before.match(/\b((?:Re|Ex parte)\s+[A-Z][A-Za-z0-9'’.,\-\s]{2,45})[\s,;]*$/);
  if (reMatch && reMatch[1]) {
    return reMatch[1].trim();
  }
  return undefined;
}

function tokenizeSignificant(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOPWORDS.has(tok));
}

export function parseAglc4Citations(text: string): Aglc4ParsedCitation[] {
  if (!text || text.length < 6) return [];
  const candidates: Aglc4ParsedCitation[] = [];

  // 1. Medium-neutral citations
  NEUTRAL_CASE_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NEUTRAL_CASE_REGEX.exec(text)) !== null) {
    const raw = m[0];
    const year = m[1];
    const court = m[2].replace(/\s+/g, ' ').trim();
    const num = m[3];
    const pinpoint = m[4]?.trim();
    candidates.push({
      kind: 'neutral_case',
      raw,
      normalized: `[${year}] ${court} ${num}`,
      start: m.index,
      end: m.index + raw.length,
      year,
      courtOrSeries: court,
      numberOrPage: num,
      pinpoint,
      precedingCaseHint: extractPrecedingCaseHint(text, m.index),
    });
  }

  // 2. Authorised & unauthorised report series citations
  REPORTED_CASE_REGEX.lastIndex = 0;
  while ((m = REPORTED_CASE_REGEX.exec(text)) !== null) {
    const raw = m[0];
    const year = m[1] || m[2];
    const vol = m[3]?.trim();
    const series = m[4].replace(/\s+/g, ' ').trim();
    const page = m[5];
    const pinpoint = [m[6], m[7]].filter(Boolean).join(' ').trim() || undefined;
    candidates.push({
      kind: 'reported_case',
      raw,
      normalized: vol ? `(${year}) ${vol} ${series} ${page}` : `[${year}] ${series} ${page}`,
      start: m.index,
      end: m.index + raw.length,
      year,
      courtOrSeries: series,
      numberOrPage: page,
      pinpoint,
      precedingCaseHint: extractPrecedingCaseHint(text, m.index),
    });
  }

  // 3. Australian legislation citations
  const LEADING_PROSE_PREFIX =
    /^(?:(?:Under|Pursuant\s+to|In|By|For|From|See|Also|Compare|Contrasted\s+with|Contrast|Applying|Apply|Against|Within|Without|Between|Beyond|With|Where|When|Whether|Although|However|While|Whereas|Note|The|An|A|Of|On|At|As|To|And|Or|But)\s+)+/;

  LEGISLATION_REGEX.lastIndex = 0;
  while ((m = LEGISLATION_REGEX.exec(text)) !== null) {
    let raw = m[0].trimEnd();
    let start = m.index;
    let statuteTitle = m[1].trim();
    const year = m[2];
    const jurisdiction = m[3];
    const pinpoint = m[4]?.trim();

    const prefixMatch = statuteTitle.match(LEADING_PROSE_PREFIX);
    if (prefixMatch && prefixMatch[0] && statuteTitle.length > prefixMatch[0].length + 3) {
      const stripLen = prefixMatch[0].length;
      statuteTitle = statuteTitle.slice(stripLen).trim();
      raw = raw.slice(stripLen);
      start += stripLen;
    }

    candidates.push({
      kind: 'legislation',
      raw,
      normalized: `${statuteTitle} ${year} (${jurisdiction})`,
      start,
      end: start + raw.length,
      year,
      statuteTitle,
      jurisdiction,
      pinpoint,
    });
  }

  if (candidates.length <= 1) return candidates;

  // Sort by start ascending, then longest span descending, and filter overlaps
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: Aglc4ParsedCitation[] = [];
  let lastEnd = -1;
  for (const item of candidates) {
    if (item.start >= lastEnd) {
      nonOverlapping.push(item);
      lastEnd = item.end;
    }
  }
  return nonOverlapping;
}

function scoreSourceForCitation(
  citation: Aglc4ParsedCitation,
  source: Aglc4ContextSource,
  preferredSet: Set<number>
): { score: number; reason: string } {
  if (!isSafeHttpUrl(source.uri)) {
    return { score: 0, reason: '' };
  }

  const titleLower = (source.title || '').toLowerCase();
  const uriLower = (source.uri || '').toLowerCase();
  const excerptLower = (source.excerpt || '').toLowerCase();
  const haystack = `${titleLower} ${uriLower} ${excerptLower}`;
  const compactHaystack = haystack.replace(/[^a-z0-9]+/g, ' ');
  const domain = normalizeDomain(source.domain || '');
  const isPreferred = preferredSet.has(source.index);

  let score = 0;
  const reasons: string[] = [];

  if (citation.kind === 'neutral_case') {
    const courtKey = (citation.courtOrSeries || '').replace(/\s+/g, '').toUpperCase();
    const year = citation.year || '';
    const num = citation.numberOrPage || '';
    const compactTarget = `${year} ${courtKey.toLowerCase()} ${num}`;
    const rawTarget = `[${year}] ${(citation.courtOrSeries || '').toLowerCase()} ${num}`;

    if (haystack.includes(rawTarget) || compactHaystack.includes(compactTarget)) {
      score += 100;
      reasons.push('Exact citation match in source');
    } else if (
      year &&
      num &&
      compactHaystack.includes(year) &&
      compactHaystack.includes(courtKey.toLowerCase()) &&
      new RegExp(`\\b${num}\\b`).test(compactHaystack)
    ) {
      score += 75;
      reasons.push('Year, court & judgment number match');
    }

    const officialDomains = COURT_TO_OFFICIAL_DOMAINS[courtKey] || [];
    const domainMatchesCourt = officialDomains.length > 0 && domainMatchesList(domain, officialDomains);
    if (domainMatchesCourt) {
      score += 22;
      reasons.push(`Official ${citation.courtOrSeries} source`);
    }

    // Check case party name overlap from preceding text
    if (citation.precedingCaseHint) {
      const partyTokens = tokenizeSignificant(citation.precedingCaseHint);
      if (partyTokens.length > 0) {
        const matched = partyTokens.filter((t) => compactHaystack.includes(t));
        const ratio = matched.length / partyTokens.length;
        if (matched.length >= 2 || (partyTokens.length === 1 && matched.length === 1)) {
          score += Math.round(50 * Math.max(0.65, ratio));
          reasons.push(`Party name match (${matched.slice(0, 2).join(', ')})`);
        } else if (matched.length === 1 && domainMatchesCourt) {
          score += 32;
          reasons.push(`Party token + official court match (${matched[0]})`);
        }
      }
    }

    if (isPreferred && domainMatchesCourt) {
      score += 35;
      reasons.push('Direct claim backing source');
    } else if (isPreferred && score >= 35) {
      score += 18;
      reasons.push('Direct claim backing source');
    }
  } else if (citation.kind === 'reported_case') {
    const seriesKey = (citation.courtOrSeries || '').replace(/\s+/g, '').toUpperCase();
    const seriesLower = (citation.courtOrSeries || '').toLowerCase();
    const page = citation.numberOrPage || '';
    const year = citation.year || '';
    const compactNorm = citation.normalized.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

    if (compactHaystack.includes(compactNorm)) {
      score += 100;
      reasons.push('Exact report citation match');
    } else if (
      seriesLower &&
      page &&
      compactHaystack.includes(seriesLower.replace(/\s+/g, ' ')) &&
      new RegExp(`\\b${page}\\b`).test(compactHaystack)
    ) {
      score += 80;
      reasons.push('Report series & page match');
    }

    const officialDomains = COURT_TO_OFFICIAL_DOMAINS[seriesKey] || [];
    const domainMatchesSeries = officialDomains.length > 0 && domainMatchesList(domain, officialDomains);
    if (domainMatchesSeries) {
      score += 20;
      reasons.push(`Official ${citation.courtOrSeries} portal`);
    }

    if (citation.precedingCaseHint) {
      const partyTokens = tokenizeSignificant(citation.precedingCaseHint);
      if (partyTokens.length > 0) {
        const matched = partyTokens.filter((t) => compactHaystack.includes(t));
        if (matched.length >= 2 || (partyTokens.length === 1 && matched.length === 1)) {
          score += 55;
          reasons.push(`Case name match (${matched.slice(0, 2).join(', ')})`);
        } else if (matched.length === 1 && (domainMatchesSeries || (year && compactHaystack.includes(year)))) {
          score += 35;
          reasons.push(`Party + year/court match (${matched[0]})`);
        }
      }
    }

    if (isPreferred && domainMatchesSeries) {
      score += 35;
      reasons.push('Direct claim backing source');
    } else if (isPreferred && score >= 35) {
      score += 18;
      reasons.push('Direct claim backing source');
    }
  } else if (citation.kind === 'legislation') {
    const jurKey = (citation.jurisdiction || '').toUpperCase();
    const jurDomains = JURISDICTION_TO_LEGISLATION_DOMAINS[jurKey] || [];
    const domainMatchesRegister = jurDomains.length > 0 && domainMatchesList(domain, jurDomains);
    const actTokens = tokenizeSignificant(citation.statuteTitle || '');
    const year = citation.year || '';
    const fullActPhrase = `${(citation.statuteTitle || '').toLowerCase()} ${year}`.replace(
      /[^a-z0-9]+/g,
      ' '
    );

    if (fullActPhrase.trim() && compactHaystack.includes(fullActPhrase.trim())) {
      score += 95;
      reasons.push('Exact Act title & year match');
    } else if (actTokens.length > 0) {
      const matched = actTokens.filter((t) => compactHaystack.includes(t));
      const ratio = matched.length / actTokens.length;
      if (matched.length >= 2 && ratio >= 0.5) {
        score += Math.round(65 * ratio);
        reasons.push(`Act title match (${matched.slice(0, 3).join(', ')})`);
      } else if (matched.length === 1 && actTokens.length === 1) {
        score += 50;
        reasons.push(`Act keyword match (${matched[0]})`);
      }
      if (year && compactHaystack.includes(year) && matched.length >= 1) {
        score += 18;
      }
    }

    if (domainMatchesRegister) {
      score += 26;
      reasons.push(`Official ${citation.jurisdiction} legislation register`);
    }

    // If this is a direct backing source for the claim and it is the official jurisdiction register,
    // allow resolution even when grounding returned a short domain title (e.g. "legislation.gov.au").
    if (isPreferred && domainMatchesRegister) {
      score += 34;
      reasons.push('Direct claim backing legislation register');
    } else if (isPreferred && score >= 35) {
      score += 15;
      reasons.push('Direct claim backing source');
    }
  }

  // Slight tie-breaker for official .gov.au / court portals over general commentary
  if (score > 0 && isOfficialLegalDomain(domain)) {
    score += 6;
  }

  return { score, reason: reasons[0] || 'Matched context source' };
}

const MIN_RESOLUTION_SCORE = 52;

export function resolveAglc4Citation(
  parsed: Aglc4ParsedCitation,
  contextSources: Aglc4ContextSource[],
  preferredSourceIndices?: number[]
): ResolvedAglc4Citation {
  const preferredSet = new Set<number>(preferredSourceIndices || []);
  let bestSource: Aglc4ContextSource | undefined;
  let bestScore = 0;
  let bestReason = '';

  for (const src of contextSources) {
    const { score, reason } = scoreSourceForCitation(parsed, src, preferredSet);
    if (score > bestScore) {
      bestScore = score;
      bestSource = src;
      bestReason = reason;
    }
  }

  const resolved = Boolean(bestSource && bestScore >= MIN_RESOLUTION_SCORE);
  return {
    ...parsed,
    resolved,
    source: resolved ? bestSource : undefined,
    matchScore: resolved ? bestScore : 0,
    matchReason: resolved ? bestReason : undefined,
    isOfficialDomain: resolved && bestSource ? isOfficialLegalDomain(bestSource.domain) : false,
  };
}

export function resolveAglc4CitationsInText(
  text: string,
  contextSources: Aglc4ContextSource[],
  preferredSourceIndices?: number[]
): ResolvedAglc4Segment[] {
  if (!text) return [];
  const parsedList = parseAglc4Citations(text);
  if (parsedList.length === 0) {
    return [{ type: 'text', text }];
  }

  const segments: ResolvedAglc4Segment[] = [];
  let cursor = 0;

  for (const parsed of parsedList) {
    if (parsed.start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, parsed.start) });
    }
    const resolved = resolveAglc4Citation(parsed, contextSources, preferredSourceIndices);
    segments.push({ type: 'citation', citation: resolved });
    cursor = parsed.end;
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', text: text.slice(cursor) });
  }

  return segments;
}

export function collectStringsFromUnknown(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (value.length >= 6) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsFromUnknown(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectStringsFromUnknown(val, out, depth + 1);
    }
  }
  return out;
}

export function extractUniqueResolvedAglc4Citations(
  entries: Array<{ text: string; preferredSourceIndices?: number[] }>,
  contextSources: Aglc4ContextSource[]
): ResolvedAglc4Citation[] {
  const byKey = new Map<string, ResolvedAglc4Citation>();

  for (const entry of entries) {
    if (!entry.text) continue;
    const parsed = parseAglc4Citations(entry.text);
    for (const item of parsed) {
      const resolved = resolveAglc4Citation(item, contextSources, entry.preferredSourceIndices);
      const key = `${resolved.kind}:${resolved.normalized.toLowerCase()}`;
      const existing = byKey.get(key);
      if (!existing || resolved.matchScore > existing.matchScore) {
        byKey.set(key, resolved);
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    if (a.resolved !== b.resolved) return a.resolved ? -1 : 1;
    return b.matchScore - a.matchScore;
  });
}
