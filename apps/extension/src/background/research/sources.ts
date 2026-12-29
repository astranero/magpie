import { makeDocShortId } from '../../lib/chunker';
import { compressText, normalizeCitations, transformOutsideCode } from '../../lib/citations';
import { extractDoi } from '../../lib/quality-gate';
import { webDomainAuthority } from '../../lib/paper-rank';
import {
  trimTruncatedTail,
  stripUnresolvableAnchors,
  dropDuplicateTables,
  stripStubCodeBlocks,
  flagBrokenFormula,
} from '../../lib/report-repair';
import { stripLeadingTitle, stripStageBriefPseudoCitations } from './prompts';
import { AGENT_LABEL_NAMES, type AgentLabel, type SourceRecord, type SourceTier } from './types';

/** Domains to actively exclude from search results (low-quality content farms). */
export const BLOCKED_DOMAINS = /^(?:(?:https?:)?\/\/)?(?:[a-z0-9-]+\.)*(?:(?:duckduckgo|youtube|google|pinterest|quora|facebook|instagram|tiktok|twitter|x)\.com(?:[/:?#]|$)|reddit\.com\/r\/)/i;

/** High-quality domains prioritized in search result ordering and tiering. */
export const HIGH_QUALITY_DOMAINS = /arxiv\.org|nature\.com|science\.org|acm\.org|ieee\.org|springer\.com|wiley\.com|(?:^|\/\/|\.)gov(?:\.\w+)?(?:[/:?#]|$)|\.edu(?:[/:?#]|$)|\.ac\.|nytimes\.com|wired\.com|arstechnica\.com|hbr\.org|mckinsey\.com|anthropic\.com|openai\.com|deepmind\.com|blog\.google|huggingface\.co|openalex\.org|github\.com|readthedocs\.io|docs\./i;

/** Publisher pages behind Cloudflare / paywalls that carry recoverable DOIs. */
export const CLOUDFLARE_GATED = /\/\/([^/]*\.)?(dl\.acm\.org|ieeexplore\.ieee\.org|link\.springer\.com|onlinelibrary\.wiley\.com|journals\.sagepub\.com|(www\.)?sciencedirect\.com)\//i;

/** Reader-proxy dead ends with no open-access recovery path. */
const DEAD_READER_HOSTS = /\/\/([^/]*\.)?linkedin\.com\/|\/\/static\.licdn\.com\/|\/\/([^/]*\.)?aimodels\.fyi\/|\/\/([^/]*\.)?researchgate\.net\/(figure|profile)\//i;

/** Mirror/aggregator hosts where a bare arXiv ID in the path is trusted. */
const PAPER_MIRRORS = /scribd\.com|researchgate\.net|semanticscholar\.org|scholar\.google|\.core\.ac\.uk/i;

/** A URL that resolves to a PDF, whatever path it is served under. */
export function looksLikePdfUrl(url: string): boolean {
  return /\.pdf($|[?#])/i.test(url) || /\/pdf\/|\/pdfdirect\//i.test(url);
}

/** URLs that can never be research sources (schema/DTDs, assets, dead proxy hosts). */
export function isJunkUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return true;
  if (/\.(dtd|xsd|css|js|ico|woff2?|ttf|svg|png|jpe?g|gif|webp)(\?|$)/i.test(url)) return true;
  if (/\/\/(www\.)?(w3\.org|schema\.org|purl\.org|xmlns\.com|ogp\.me)\//i.test(url)) return true;
  if (looksLikePdfUrl(url)) return false;
  return DEAD_READER_HOSTS.test(url);
}

/** Extract an arXiv paper ID from an arXiv or HuggingFace papers URL. */
export function extractArxivId(url: string): string | null {
  const absMatch = url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i);
  if (absMatch) return absMatch[1];
  const hfMatch = url.match(/huggingface\.co\/papers\/(\d{4}\.\d{4,5})/i);
  if (hfMatch) return hfMatch[1];
  return null;
}

/** Tag each chunk with its real anchorId inside `<c>` markers for LLM citation. */
export function buildAnchoredContext(
  chunks: { anchorId: string; docId: string; heading: string; text: string }[],
  titleByDoc?: Map<string, string>
): string {
  let context = '';
  let currentDocId = '';
  for (const c of chunks) {
    if (c.docId !== currentDocId) {
      const label = titleByDoc?.get(c.docId);
      context += `\n[Source: ${label || c.docId}]\n`;
      currentDocId = c.docId;
    }
    const compressed = compressText(c.text);
    context += `<c>${c.anchorId}</c> ${c.heading ? `${c.heading}\n` : ''}${compressed}\n\n`;
  }
  return context;
}

/** High-authority vs standard tier from existing pipeline signals. */
export function sourceTier(url: string, citations?: number): SourceTier {
  if ((citations ?? 0) >= 10) return 'high';
  if (HIGH_QUALITY_DOMAINS.test(url) || /arxiv\.org/i.test(url) || extractDoi(url)) return 'high';
  return 'standard';
}

/** Modest logit boost favoring high-tier / well-cited / authoritative sources. */
export function qualityBoostValue(tier: SourceTier, citations?: number, url?: string): number {
  return (tier === 'high' ? 1.5 : 0)
    + 0.4 * Math.log10(1 + Math.max(0, citations ?? 0))
    + webDomainAuthority(url ?? '');
}

/** Title heuristic catching database-flagged retracted or withdrawn papers. */
export function isRetractedTitle(title?: string): boolean {
  return !!title && /^\s*(retracted|withdrawn)\b|\bretraction\s*(note|of|:)|\(retracted\b/i.test(title);
}

/** Canonical document identity collapsing arXiv/DOI/mirror faces of one work. */
export function canonicalSourceKey(url: string): string {
  const u = (url || '').trim();
  if (!u) return '';
  const arx = extractCanonicalArxivId(u);
  if (arx) return `arxiv:${arx}`;
  const doi = extractDoi(u);
  if (doi) return `doi:${doi.toLowerCase()}`;
  return normalizeFallbackUrl(u);
}

function extractCanonicalArxivId(u: string): string | null {
  const direct = u.match(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/i)?.[1]
    ?? u.match(/huggingface\.co\/papers\/(\d{4}\.\d{4,5})/i)?.[1]
    ?? null;
  if (direct) return direct;
  if (!PAPER_MIRRORS.test(u)) return null;
  return u.match(/(\d{4}\.\d{4,5})(?:v\d+)?/)?.[1] ?? null;
}

const TRACKING_PARAM_RE = /^(?:utm(?:_.*)?|fbclid|gclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|ref_url|spm|_hsenc|_hsmi|hsctatracking|yclid|twclid|s_kwcid|mkt_tok|vero_id|oly_anon_id|oly_enc_id)$/i;

function normalizeFallbackUrl(u: string): string {
  try {
    const p = new URL(u.includes('://') ? u : `https://${u}`);
    const host = p.host.replace(/^www\./i, '').toLowerCase();
    const path = p.pathname.replace(/\/+$/, '').replace(/\.(html?|pdf)$/i, '').toLowerCase();
    const kept: [string, string][] = [];
    p.searchParams.forEach((val, key) => {
      if (!TRACKING_PARAM_RE.test(key)) kept.push([key.toLowerCase(), val]);
    });
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const query = kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
    return `${host}${path}${query}`;
  } catch {
    return u.toLowerCase();
  }
}

function findMatchingRecordIndex(
  keyToIdx: Map<string, number>,
  docKey: string,
  canonKey: string
): number {
  const byDoc = docKey ? keyToIdx.get(docKey) : undefined;
  if (byDoc !== undefined) return byDoc;
  const byCanon = canonKey ? keyToIdx.get(canonKey) : undefined;
  return byCanon ?? -1;
}

function upsertDedupedRecord(
  r: SourceRecord,
  keyToIdx: Map<string, number>,
  out: SourceRecord[]
): void {
  const docKey = r.docId ? `doc:${r.docId}` : '';
  const canon = canonicalSourceKey(r.url);
  const canonKey = canon ? `canon:${canon}` : '';
  if (!docKey && !canonKey) return;

  let idx = findMatchingRecordIndex(keyToIdx, docKey, canonKey);
  if (idx === -1) {
    idx = out.length;
    out.push(r);
  } else if (r.tier === 'high' && out[idx].tier !== 'high') {
    out[idx] = r;
  }
  if (docKey) keyToIdx.set(docKey, idx);
  if (canonKey) keyToIdx.set(canonKey, idx);
}

/**
 * Collapse records pointing at the same document (by docId or canonical URL key),
 * promoting the higher-tier record when merging.
 */
export function dedupeSourceRecords(records: SourceRecord[]): SourceRecord[] {
  const keyToIdx = new Map<string, number>();
  const out: SourceRecord[] = [];
  for (const r of records) {
    upsertDedupedRecord(r, keyToIdx, out);
  }
  return out;
}

/** Escape parens and pipes so a URL doesn't break markdown links or table cells. */
function escLinkUrl(url: string): string {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\|/g, '%7C');
}

/** Markdown link for source lists: title when known, bare URL otherwise. */
export function sourceEntry(title: string | undefined, url: string): string {
  const t = (title || '').replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim();
  const safeUrl = escLinkUrl(url);
  return t && t !== url ? `[${t}](${safeUrl})` : url;
}

/** Render a SourceRecord as the markdown link used in the report's Sources list. */
export function renderSourceEntry(r: SourceRecord): string {
  return sourceEntry(r.title, r.url);
}

function buildUniqueShortMap(records: SourceRecord[]): Map<string, SourceRecord> {
  const byShort = new Map<string, SourceRecord>();
  const collided = new Set<string>();
  for (const r of records) {
    if (!r.docId) continue;
    const short = makeDocShortId(r.docId);
    const prior = byShort.get(short);
    if (prior && prior.docId !== r.docId) {
      collided.add(short);
      continue;
    }
    if (!prior) byShort.set(short, r);
  }
  for (const short of collided) byShort.delete(short);
  return byShort;
}

function assignCitationNumber(
  short: string,
  rec: SourceRecord,
  numByShort: Map<string, number>,
  numByCanon: Map<string, number>,
  cited: SourceRecord[]
): number {
  const existing = numByShort.get(short);
  if (existing !== undefined) return existing;
  const canon = canonicalSourceKey(rec.url);
  const shared = canon ? numByCanon.get(canon) : undefined;
  if (shared !== undefined) {
    numByShort.set(short, shared);
    return shared;
  }
  const n = cited.length + 1;
  numByShort.set(short, n);
  if (canon) numByCanon.set(canon, n);
  cited.push(rec);
  return n;
}

function formatCitationLink(n: number, anchor: string, rec: SourceRecord): string {
  if (rec.docId) return `[[${n}](#cite:${anchor})]`;
  return rec.url ? `[[${n}](${escLinkUrl(rec.url)})]` : `[${n}]`;
}

/**
 * Rewrite inline `[shortId.sN.pM]` anchors into numbered `#cite:` links aligned
 * with the Sources list order, leaving colliding or unknown anchors raw.
 */
export function linkifyReportCitations(
  synthesis: string,
  records: SourceRecord[]
): { text: string; cited: SourceRecord[] } {
  const byShort = buildUniqueShortMap(records);
  const numByShort = new Map<string, number>();
  const numByCanon = new Map<string, number>();
  const cited: SourceRecord[] = [];
  const normalized = normalizeCitations(synthesis);
  const re = /\[(([a-z]\w{1,8})\.s\d+\.p\d+(?:\.\d+)?)\]/gi;
  const text = transformOutsideCode(normalized, (seg) =>
    seg.replace(re, (full, anchor: string, short: string) => {
      const rec = byShort.get(short);
      if (!rec) return full;
      const n = assignCitationNumber(short, rec, numByShort, numByCanon, cited);
      return formatCitationLink(n, anchor, rec);
    })
  );
  return { text, cited };
}

/** Markdown body for the standalone "Research Sources" browsable document. */
export function buildSourcesDocMarkdown(topic: string, records: SourceRecord[]): string {
  const unique = dedupeSourceRecords(records).filter(r => r.url);
  const high = unique.filter(r => r.tier === 'high').length;

  let body =
    `Consolidated source list for the research run on **${topic}**. ` +
    `${unique.length} source(s), ${high} high-authority. ` +
    `Every source below is stored as its own document in this workspace — report citations resolve to those documents, not to this list.\n`;

  const order: AgentLabel[] = ['ACADEMIC', 'WEB', 'NEWS', 'MCP'];
  for (const label of order) {
    const group = unique.filter(r => r.label === label);
    if (group.length === 0) continue;
    body += `\n## ${AGENT_LABEL_NAMES[label]} (${group.length})\n\n`;
    body += `| Source | Tier | Citations |\n|---|---|---|\n`;
    for (const r of group) {
      const link = renderSourceEntry(r).replace(/\|/g, '\\|');
      const tier = r.tier === 'high' ? '★ high' : 'standard';
      const cites = typeof r.citations === 'number' ? String(r.citations) : '—';
      body += `| ${link} | ${tier} | ${cites} |\n`;
    }
  }
  return body;
}

function buildDomainConcentrationNote(cited: SourceRecord[]): string {
  const byHost = new Map<string, number>();
  for (const r of cited) {
    if (r.tier === 'high') continue;
    let host = '';
    try { host = new URL(r.url).host.replace(/^www\./i, ''); } catch { /* no host */ }
    if (host) byHost.set(host, (byHost.get(host) ?? 0) + 1);
  }
  const heavy = [...byHost.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
  if (heavy.length === 0) return '';
  const notes = heavy.map(([host, n]) => `${n} citations come from \`${host}\``).join('; ');
  return `\n\n_Source note: ${notes} — weigh these as one voice, not independent corroboration._`;
}

/**
 * Assemble the final report body: linkified citations + numbered Sources list
 * + Additional sources reviewed + non-primary domain concentration note.
 */
export function assembleReportBody(
  synthesis: string,
  topic: string,
  sources: SourceRecord[]
): { body: string; cited: SourceRecord[]; ordered: SourceRecord[] } {
  const cleaned = trimTruncatedTail(stripStageBriefPseudoCitations(stripLeadingTitle(synthesis, topic)));
  const { text: linked, cited } = linkifyReportCitations(cleaned, sources);
  const linkedSynthesis = flagBrokenFormula(stripStubCodeBlocks(dropDuplicateTables(stripUnresolvableAnchors(linked))));

  const citedLines = cited.map((r, i) => `${i + 1}. ${renderSourceEntry(r)}`);
  const citedDocIds = new Set(cited.map(r => r.docId).filter(Boolean));
  const citedCanon = new Set(cited.map(r => canonicalSourceKey(r.url)).filter(Boolean));
  const reviewed = dedupeSourceRecords(sources).filter(r =>
    (r.url || r.title) &&
    !(r.docId && citedDocIds.has(r.docId)) &&
    !citedCanon.has(canonicalSourceKey(r.url))
  );

  let body = `${linkedSynthesis}\n\n## Sources\n${citedLines.join('\n')}`;
  if (reviewed.length) {
    const revLines = reviewed.map((r, i) => `${i + 1}. ${renderSourceEntry(r)}`);
    body += `\n\n## Additional sources reviewed\n${revLines.join('\n')}`;
  }
  body += buildDomainConcentrationNote(cited);

  return { body, cited, ordered: [...cited, ...reviewed] };
}
