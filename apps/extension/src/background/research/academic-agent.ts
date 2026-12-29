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
import { extractArxivId, isJunkUrl, isRetractedTitle, sourceTier } from './sources';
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
}

async function restoreAcademicCache(
  projectId: string,
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<RestoredCache> {
  const sources: SourceRecord[] = [];
  const docIds: string[] = [];
  const titles = new Set<string>();
  try {
    const existingDocs = await listDocuments(projectId);
    const urlToDocId = new Map(existingDocs.map(d => [d.url, d.id]));
    const cachedPages = (await listPages()).filter(p => p.label === 'ACADEMIC').reverse();
    const cacheRestoreCap = Math.min(cachedPages.length, Math.floor(getActiveLimits().totalSourcesCap / 2));
    let restored = 0;
    let alreadyLinked = 0;

    for (const page of cachedPages.slice(0, cacheRestoreCap)) {
      if (signal?.aborted) throwIfAborted(signal);
      const existingDocId = urlToDocId.get(page.url);
      let cachedDocId: string;
      if (existingDocId) {
        cachedDocId = existingDocId;
        alreadyLinked++;
      } else {
        await yieldToEventLoop();
        cachedDocId = await indexResearchDoc(projectId, page.title, page.url, page.markdown, 'ACADEMIC');
        restored++;
      }
      docIds.push(cachedDocId);
      if (page.url.startsWith('http') && !isJunkUrl(page.url)) {
        sources.push({ url: page.url, title: page.title, label: 'ACADEMIC', docId: cachedDocId, tier: sourceTier(page.url) });
      }
      titles.add(page.title.toLowerCase().trim());
    }

    const skipped = cachedPages.length - Math.min(cachedPages.length, cacheRestoreCap);
    if (alreadyLinked + restored > 0) {
      const summary = '[ACADEMIC] Cache: ' + String(alreadyLinked) + ' already indexed, ' + String(restored) + ' new'
        + (skipped > 0 ? ', ' + String(skipped) + ' older skipped' : '');
      onProgress(summary);
    }
  } catch { /* cache is best-effort */ }
  return { sources, docIds, titles };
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

async function queryAcademicProviders(
  searchQueries: string[],
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<AcademicPaper[]> {
  const papers: AcademicPaper[] = [];
  await Promise.allSettled(
    searchQueries.map(async (q, qIdx) => {
      if (qIdx > 0) await new Promise(r => setTimeout(r, qIdx * 250));
      if (signal?.aborted) return;
      const qLabel = searchQueries.length > 1 ? `: "${q.slice(0, 70)}"` : '…';
      onProgress(`[ACADEMIC] Querying academic indexes${qLabel}`);
      await queryProvidersForTerm(q, papers, onProgress, signal);
    })
  );
  if (signal?.aborted) throwIfAborted(signal);
  return papers;
}

function dedupeAcademicPapers(papers: AcademicPaper[], cachedTitles: Set<string>): AcademicPaper[] {
  const seen = new Set<string>(cachedTitles);
  const deduped: AcademicPaper[] = [];
  for (const p of papers) {
    const key = p.title.toLowerCase().trim();
    if (seen.has(key)) continue;
    seen.add(key);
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
  } catch {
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

async function ingestSinglePaper(
  p: AcademicPaper,
  ctx: {
    projectId: string;
    onProgress: (s: string) => void;
    signal?: AbortSignal;
    llmChatFn?: LlmChatFn;
    sources: SourceRecord[];
    docIds: string[];
  }
): Promise<void> {
  if (ctx.signal?.aborted) throwIfAborted(ctx.signal);
  await yieldToEventLoop();

  const arxivId = extractArxivId(p.url);
  const sourceUrl = arxivId ? `https://arxiv.org/abs/${arxivId}` : (p.url || '');

  // Pre-PDF dedup: reuse already-indexed library doc without re-downloading PDF.
  if (sourceUrl) {
    const existingDoc = await findExistingDocumentByUrl(sourceUrl).catch(() => undefined);
    if (existingDoc) {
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
      return;
    }
  }

  const headerLine = buildPaperHeader(p);
  const abstractSection = `## Abstract\n\n${p.abstract}`;
  const fullText = await resolvePaperFullText(p, arxivId, ctx.onProgress, ctx.signal, ctx.llmChatFn);
  const md = fullText
    ? `${headerLine}\n\n${abstractSection}\n\n## Full Paper\n\n${fullText}`
    : `${headerLine}\n\n${abstractSection}`;

  const bibtex = generateBibtex({
    title: p.title, authors: p.authors, year: p.year, doi: p.doi, venue: p.venue, url: sourceUrl || undefined,
  });
  const paperDocId = await indexResearchDoc(ctx.projectId, p.title, sourceUrl, md, 'ACADEMIC', bibtex);
  ctx.docIds.push(paperDocId);
  if (sourceUrl) {
    ctx.sources.push({
      url: sourceUrl, title: p.title, label: 'ACADEMIC', docId: paperDocId,
      tier: sourceTier(sourceUrl, p.citations), citations: p.citations,
    });
  }
  const key = p.title.toLowerCase().trim();
  await savePage({ url: sourceUrl || `paper:${key}`, title: p.title, markdown: md, label: 'ACADEMIC' }).catch(() => {});
}

/** Academic agent: multi-index paper search, algorithmic ranking, and serial ingestion. */
export async function runAcademicAgent(opts: RunAcademicAgentOptions): Promise<AgentOutcome> {
  const cached: RestoredCache = opts.restoreCache !== false
    ? await restoreAcademicCache(opts.projectId, opts.onProgress, opts.signal)
    : { sources: [], docIds: [], titles: new Set<string>() };

  const searchQueries = (opts.queries?.length ? opts.queries : [opts.topic]).slice(0, 3);
  const papers = await queryAcademicProviders(searchQueries, opts.onProgress, opts.signal);

  const sources: SourceRecord[] = [...cached.sources];
  const docIds: string[] = [...cached.docIds];

  const limits = getActiveLimits();
  const academicCap = Math.min(
    limits.s2Limit + limits.hfLimit,
    Math.floor(limits.totalSourcesCap / 2),
    opts.maxSources ?? limits.totalSourcesCap
  );
  if (academicCap <= 0) return { label: 'ACADEMIC', sources, docIds };

  const deduped = dedupeAcademicPapers(papers, cached.titles);
  const filtered = filterAcademicPapers(deduped, opts.onProgress);
  const selected = rankAndOrderPapers(filtered, academicCap, opts.onProgress);

  for (const p of selected) {
    await ingestSinglePaper(p, {
      projectId: opts.projectId,
      onProgress: opts.onProgress,
      signal: opts.signal,
      llmChatFn: opts.llmChatFn,
      sources,
      docIds,
    });
  }

  const fullTextCount = selected.filter(p => extractArxivId(p.url)).length;
  opts.onProgress(`[ACADEMIC] Indexed ${docIds.length} paper(s) (${fullTextCount} with full text)`);
  return { label: 'ACADEMIC', sources, docIds };
}
