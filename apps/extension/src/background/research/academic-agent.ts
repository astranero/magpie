import { linkDocumentToProject, listDocuments, findExistingDocumentByUrl } from '../../lib/db';
import { savePage, listPages } from '../../lib/research-store';
import { pdfUrlToBody } from '../../lib/pdf-parser';
import { extractDoi } from '../../lib/quality-gate';
import { generateBibtex } from '../../lib/bibtex';
import { rankPapers } from '../../lib/paper-rank';
import {
  fetchArxivFullText,
  resolveOpenAccessPdfUrl,
  searchCrossRef,
  searchHuggingFacePapers,
  searchOpenAlex,
  searchPubMed,
  searchSemanticScholar,
} from './academic-api';
import { indexResearchDoc } from './indexing';
import { buildCleanedPdfDoc, cleanPdfText, isGarbledPdf } from './pdf-quality';
import {
  getActiveAcademicDepth,
  getActiveLimits,
  getActiveQuality,
  throwIfAborted,
  yieldToEventLoop,
} from './runtime-state';
import { canonicalSourceKey, extractArxivId, isJunkUrl, isRetractedTitle, sourceTier } from './sources';
import type { AcademicPaper, AgentOutcome, LlmChatFn, SourceRecord } from './types';

export interface RunAcademicAgentOptions {
  projectId: string;
  topic: string;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  llmChatFn?: LlmChatFn;
  queries?: string[];
  restoreCache?: boolean;
  maxSources?: number;
}

interface RestoredCache {
  sources: SourceRecord[];
  docIds: string[];
  titles: Set<string>;
  keys: Set<string>;
  fullTextCount: number;
}

function paperCanonicalKey(p: Pick<AcademicPaper, 'url' | 'doi'>): string {
  const fromUrl = canonicalSourceKey(p.url || '');
  if (fromUrl) return fromUrl;
  return p.doi ? `doi:${p.doi.trim().toLowerCase()}` : '';
}

async function restoreCachedPage(
  projectId: string,
  page: { url: string; title: string; markdown: string },
  urlToDoc: Map<string, { id: string; content?: string }>,
  state: RestoredCache & { restored: number; alreadyLinked: number },
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) throwIfAborted(signal);
  const existingDoc = urlToDoc.get(page.url);
  let cachedDocId: string;
  if (existingDoc) {
    cachedDocId = existingDoc.id;
    state.alreadyLinked++;
  } else {
    await yieldToEventLoop();
    cachedDocId = await indexResearchDoc(projectId, page.title, page.url, page.markdown, 'ACADEMIC');
    state.restored++;
  }
  if (!state.docIds.includes(cachedDocId)) {
    state.docIds.push(cachedDocId);
    if ((existingDoc?.content ?? page.markdown)?.includes('## Full Paper')) state.fullTextCount++;
    if (page.url.startsWith('http') && !isJunkUrl(page.url)) {
      state.sources.push({ url: page.url, title: page.title, label: 'ACADEMIC', docId: cachedDocId, tier: sourceTier(page.url) });
    }
  }
  state.titles.add(page.title.toLowerCase().trim());
  const canon = canonicalSourceKey(page.url);
  if (canon) state.keys.add(canon);
}

async function restoreAcademicCache(
  projectId: string,
  onProgress: (s: string) => void,
  maxRestore: number,
  signal?: AbortSignal
): Promise<RestoredCache> {
  const state: RestoredCache & { restored: number; alreadyLinked: number } = {
    sources: [], docIds: [], titles: new Set<string>(), keys: new Set<string>(),
    fullTextCount: 0, restored: 0, alreadyLinked: 0,
  };
  if (maxRestore <= 0) return state;
  try {
    const existingDocs = await listDocuments(projectId);
    const urlToDoc = new Map(existingDocs.map(d => [d.url, d]));
    const cachedPages = (await listPages()).filter(p => p.label === 'ACADEMIC').reverse();
    const cacheRestoreCap = Math.min(cachedPages.length, maxRestore);

    for (const page of cachedPages.slice(0, cacheRestoreCap)) {
      await restoreCachedPage(projectId, page, urlToDoc, state, signal);
    }

    const skipped = cachedPages.length - cacheRestoreCap;
    if (state.alreadyLinked + state.restored > 0) {
      const summary = '[ACADEMIC] Cache: ' + String(state.alreadyLinked) + ' already indexed, ' + String(state.restored) + ' new'
        + (skipped > 0 ? ', ' + String(skipped) + ' older skipped' : '');
      onProgress(summary);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    /* cache is best-effort */
  }
  return state;
}

async function queryProvidersForTerm(
  query: string,
  papers: AcademicPaper[],
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const limits = getActiveLimits();
  const tasks: Array<Promise<void>> = [
    searchSemanticScholar(query, signal)
      .then(res => { papers.push(...res); })
      .catch((e: any) => onProgress(`[ACADEMIC] Semantic Scholar unavailable (${e.message}) — continuing`)),
    searchHuggingFacePapers(query, signal)
      .then(res => { papers.push(...res); })
      .catch((e: any) => onProgress(`[ACADEMIC] HuggingFace papers unavailable (${e.message}) — continuing`)),
    searchOpenAlex(query, Math.max(limits.crossrefRows, 6), signal)
      .then(res => { papers.push(...res); })
      .catch((e: any) => onProgress(`[ACADEMIC] OpenAlex unavailable (${e.message}) — continuing`)),
    searchPubMed(query, Math.max(limits.crossrefRows, 8), signal)
      .then(pm => {
        if (pm.length) onProgress(`[ACADEMIC] PubMed: ${pm.length} biomedical result(s)`);
        papers.push(...pm);
      })
      .catch((e: any) => onProgress(`[ACADEMIC] PubMed unavailable (${e.message}) — continuing`)),
  ];
  if (limits.crossrefRows > 0) {
    tasks.push(
      searchCrossRef(query, limits.crossrefRows, signal)
        .then(res => { papers.push(...res); })
        .catch((e: any) => onProgress(`[ACADEMIC] CrossRef unavailable (${e.message}) — continuing`))
    );
  }
  await Promise.allSettled(tasks);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function queryAcademicProviders(
  searchQueries: string[],
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<AcademicPaper[]> {
  const papers: AcademicPaper[] = [];
  await Promise.allSettled(
    searchQueries.map(async (q, qIdx) => {
      if (signal?.aborted) return;
      if (qIdx > 0) await sleepWithSignal(qIdx * 250, signal);
      if (signal?.aborted) return;
      const qLabel = searchQueries.length > 1 ? `: "${q.slice(0, 70)}"` : '…';
      onProgress(`[ACADEMIC] Querying academic indexes${qLabel}`);
      await queryProvidersForTerm(q, papers, onProgress, signal);
    })
  );
  if (signal?.aborted) throwIfAborted(signal);
  return papers;
}

function dedupeAcademicPapers(
  papers: AcademicPaper[],
  cachedTitles: Set<string>,
  cachedKeys: Set<string> = new Set<string>()
): AcademicPaper[] {
  const seenTitles = new Set<string>(cachedTitles);
  const seenKeys = new Set<string>(cachedKeys);
  const deduped: AcademicPaper[] = [];
  for (const p of papers) {
    const titleKey = p.title.toLowerCase().trim();
    const sourceKey = paperCanonicalKey(p);
    if (seenTitles.has(titleKey) || (sourceKey && seenKeys.has(sourceKey))) continue;
    seenTitles.add(titleKey);
    if (sourceKey) seenKeys.add(sourceKey);
    deduped.push(p);
  }
  return deduped;
}

function filterAcademicPapers(papers: AcademicPaper[], onProgress: (s: string) => void): AcademicPaper[] {
  const retractedCount = papers.filter(p => isRetractedTitle(p.title)).length;
  let list = retractedCount > 0 ? papers.filter(p => !isRetractedTitle(p.title)) : papers;
  if (retractedCount > 0) {
    onProgress(`[ACADEMIC] Dropped ${retractedCount} retracted/withdrawn paper(s)`);
  }
  if (getActiveQuality() !== 'high') return list;

  const nowYear = new Date().getFullYear();
  const kept = list.filter(p => p.citations === undefined || p.citations >= 10 || Number(p.year) >= nowYear - 1);
  if (kept.length >= 5) {
    onProgress(`[ACADEMIC] High-quality mode: ${kept.length}/${list.length} papers (≥10 citations or ≤1 year old)`);
    list = kept;
  }
  return list;
}

function rankAndOrderPapers(
  papers: AcademicPaper[],
  academicCap: number,
  onProgress: (s: string) => void
): AcademicPaper[] {
  const rankedAll = rankPapers(
    papers.map(p => Object.assign(p, { hasFullText: !!extractArxivId(p.url) })),
    academicCap
  );
  if (papers.length > rankedAll.length) {
    const withCites = rankedAll.filter(p => (p.citations ?? 0) > 0);
    const avg = withCites.length
      ? Math.round(withCites.reduce((n, p) => n + (p.citations || 0), 0) / withCites.length)
      : 0;
    const recentCount = rankedAll.filter(p => Number(p.year) >= new Date().getFullYear() - 1).length;
    onProgress(`[ACADEMIC] Ranked ${papers.length} papers → selected ${rankedAll.length} (avg ${avg} citations, ${recentCount} from the last year)`);
  }
  return [...rankedAll].sort((a, b) => (extractArxivId(a.url) ? 0 : 1) - (extractArxivId(b.url) ? 0 : 1));
}

async function tryOpenAccessPdfBody(
  p: AcademicPaper,
  doi: string,
  onProgress: (s: string) => void,
  signal?: AbortSignal,
  llmChatFn?: LlmChatFn
): Promise<string | null> {
  onProgress(`[ACADEMIC] Seeking open-access full text: "${p.title.slice(0, 60)}"`);
  try {
    const oa = await resolveOpenAccessPdfUrl(doi, signal);
    if (!oa?.pdfUrl) {
      onProgress(`[ACADEMIC] ✗ No open-access PDF, using abstract: "${p.title.slice(0, 60)}"`);
      return null;
    }
    const body = await pdfUrlToBody(oa.pdfUrl, undefined, true);
    const clean = body.replace(/## Page \d+\n\n\*\(no extractable text\)\*/g, '').trim();
    if (clean.length <= 200) return null;
    const cleaned = llmChatFn && isGarbledPdf(body)
      ? await cleanPdfText(body, llmChatFn).catch(() => body)
      : body;
    const result = cleaned !== body ? buildCleanedPdfDoc(cleaned, body) : body;
    onProgress(`[ACADEMIC] ✓ Open-access full text captured${cleaned !== body ? ' (cleaned)' : ''}: "${p.title.slice(0, 60)}"`);
    return result;
  } catch (err: unknown) {
    if (signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
      throwIfAborted(signal);
      throw err;
    }
    onProgress(`[ACADEMIC] ✗ Full-text fetch failed, using abstract: "${p.title.slice(0, 60)}"`);
    return null;
  }
}

async function resolvePaperFullText(
  p: AcademicPaper,
  arxivId: string | null,
  onProgress: (s: string) => void,
  signal?: AbortSignal,
  llmChatFn?: LlmChatFn
): Promise<string | null> {
  if (getActiveAcademicDepth() !== 'full') return null;
  if (arxivId) {
    onProgress(`[ACADEMIC] Fetching full text: "${p.title.slice(0, 60)}"`);
    const fullText = await fetchArxivFullText(arxivId, signal, llmChatFn);
    if (fullText) {
      const wasClean = fullText.includes('## Raw PDF extraction');
      onProgress(`[ACADEMIC] ✓ Full text captured${wasClean ? ' (cleaned)' : ''}: "${p.title.slice(0, 60)}"`);
      return fullText;
    }
    onProgress(`[ACADEMIC] ✗ PDF unavailable, using abstract: "${p.title.slice(0, 60)}"`);
    return null;
  }
  const doi = p.doi || extractDoi(p.url);
  return doi ? tryOpenAccessPdfBody(p, doi, onProgress, signal, llmChatFn) : null;
}

function buildPaperHeader(p: AcademicPaper): string {
  const yearPart = p.year ? ` (${p.year})` : '';
  const citePart = typeof p.citations === 'number' ? `\n**Citations:** ${p.citations}` : '';
  const venuePart = p.venue ? `\n**Venue:** ${p.venue}` : '';
  return `# ${p.title}\n\n**Authors:** ${p.authors || 'Unknown'}${yearPart}${citePart}${venuePart}`;
}

interface IngestPaperContext {
  projectId: string;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  llmChatFn?: LlmChatFn;
  sources: SourceRecord[];
  docIds: string[];
}

async function tryReuseExistingPaper(
  p: AcademicPaper,
  sourceUrl: string,
  ctx: IngestPaperContext
): Promise<{ reused: boolean; hasFullText: boolean }> {
  if (!sourceUrl) return { reused: false, hasFullText: false };
  const existingDoc = await findExistingDocumentByUrl(sourceUrl).catch(() => undefined);
  if (!existingDoc) return { reused: false, hasFullText: false };
  if (ctx.docIds.includes(existingDoc.id)) return { reused: true, hasFullText: false };

  await linkDocumentToProject(ctx.projectId, existingDoc.id).catch(() => {});
  ctx.docIds.push(existingDoc.id);
  ctx.sources.push({
    url: sourceUrl,
    title: existingDoc.title || p.title,
    label: 'ACADEMIC',
    docId: existingDoc.id,
    tier: sourceTier(sourceUrl, p.citations),
    citations: p.citations,
  });
  ctx.onProgress(`[ACADEMIC] ✓ Reused indexed paper: "${p.title.slice(0, 60)}"`);
  return { reused: true, hasFullText: Boolean(existingDoc.content?.includes('## Full Paper')) };
}

async function ingestSinglePaper(p: AcademicPaper, ctx: IngestPaperContext): Promise<boolean> {
  if (ctx.signal?.aborted) throwIfAborted(ctx.signal);
  await yieldToEventLoop();

  const arxivId = extractArxivId(p.url);
  const sourceUrl = arxivId ? `https://arxiv.org/abs/${arxivId}` : (p.url || '');
  const reuse = await tryReuseExistingPaper(p, sourceUrl, ctx);
  if (reuse.reused) return reuse.hasFullText;

  const headerLine = buildPaperHeader(p);
  const abstractSection = `## Abstract\n\n${p.abstract}`;
  const fullText = await resolvePaperFullText(p, arxivId, ctx.onProgress, ctx.signal, ctx.llmChatFn);
  throwIfAborted(ctx.signal);
  const md = fullText
    ? `${headerLine}\n\n${abstractSection}\n\n## Full Paper\n\n${fullText}`
    : `${headerLine}\n\n${abstractSection}`;

  const bibtex = generateBibtex({
    title: p.title, authors: p.authors, year: p.year, doi: p.doi, venue: p.venue, url: sourceUrl || undefined,
  });
  const paperDocId = await indexResearchDoc(ctx.projectId, p.title, sourceUrl, md, 'ACADEMIC', bibtex);
  if (!ctx.docIds.includes(paperDocId)) {
    ctx.docIds.push(paperDocId);
    if (sourceUrl) {
      ctx.sources.push({
        url: sourceUrl, title: p.title, label: 'ACADEMIC', docId: paperDocId,
        tier: sourceTier(sourceUrl, p.citations), citations: p.citations,
      });
    }
  }
  const key = p.title.toLowerCase().trim();
  await savePage({ url: sourceUrl || `paper:${key}`, title: p.title, markdown: md, label: 'ACADEMIC' }).catch(() => {});
  return Boolean(fullText);
}

/** Academic agent: multi-index paper search, algorithmic ranking, and serial ingestion. */
export async function runAcademicAgent(opts: RunAcademicAgentOptions): Promise<AgentOutcome> {
  const limits = getActiveLimits();
  const halfTotalCap = Math.floor(limits.totalSourcesCap / 2);
  const totalBudget = Math.min(limits.totalSourcesCap, opts.maxSources ?? limits.totalSourcesCap);
  if (totalBudget <= 0) return { label: 'ACADEMIC', sources: [], docIds: [] };

  const cacheRestoreLimit = Math.min(halfTotalCap, totalBudget);
  const cached: RestoredCache = opts.restoreCache !== false && cacheRestoreLimit > 0
    ? await restoreAcademicCache(opts.projectId, opts.onProgress, cacheRestoreLimit, opts.signal)
    : { sources: [], docIds: [], titles: new Set<string>(), keys: new Set<string>(), fullTextCount: 0 };

  const sources: SourceRecord[] = [...cached.sources];
  const docIds: string[] = [...cached.docIds];

  const remainingTotal = Math.max(0, totalBudget - cached.docIds.length);
  const remainingHalfCap = Math.max(0, halfTotalCap - cached.docIds.length);
  const academicCap = Math.min(limits.s2Limit + limits.hfLimit, remainingHalfCap, remainingTotal);
  if (academicCap <= 0) return { label: 'ACADEMIC', sources, docIds };

  const searchQueries = (opts.queries?.length ? opts.queries : [opts.topic]).slice(0, 3);
  const papers = await queryAcademicProviders(searchQueries, opts.onProgress, opts.signal);

  const deduped = dedupeAcademicPapers(papers, cached.titles, cached.keys);
  const filtered = filterAcademicPapers(deduped, opts.onProgress);
  const selected = rankAndOrderPapers(filtered, academicCap, opts.onProgress);

  let fullTextCount = cached.fullTextCount;
  for (const p of selected) {
    const hasFullText = await ingestSinglePaper(p, {
      projectId: opts.projectId,
      onProgress: opts.onProgress,
      signal: opts.signal,
      llmChatFn: opts.llmChatFn,
      sources,
      docIds,
    });
    if (hasFullText) fullTextCount++;
  }

  opts.onProgress(`[ACADEMIC] Indexed ${docIds.length} paper(s) (${fullTextCount} with full text)`);
  return { label: 'ACADEMIC', sources, docIds };
}
