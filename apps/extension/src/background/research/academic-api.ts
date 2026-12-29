import { getPage } from '../../lib/research-store';
import { pdfUrlToBody } from '../../lib/pdf-parser';
import { openAlexWorkToPaper, parsePubMedArticles, parsePubMedIds } from '../../lib/academic-sources';
import { crumb } from '../../lib/crash-log';
import { assertFetchOk } from '../../lib/prompt-guard';
import { s2Fetch } from './fetch-utils';
import { buildCleanedPdfDoc, cleanPdfText, isGarbledPdf } from './pdf-quality';
import { apiSignal, getActiveLimits, throwIfAborted } from './runtime-state';
import { CLOUDFLARE_GATED, extractArxivId } from './sources';
import type { AcademicPaper, LlmChatFn, ParsedPage } from './types';

function mapS2Paper(p: any): AcademicPaper {
  return {
    title: p.title || 'Untitled',
    abstract: p.abstract || '',
    year: p.year ? String(p.year) : '',
    authors: (p.authors || []).map((a: any) => a.name).filter(Boolean).join(', '),
    url: p.externalIds?.ArXiv ? `https://arxiv.org/abs/${p.externalIds.ArXiv}` : (p.url || ''),
    venue: p.venue || undefined,
    doi: p.externalIds?.DOI || undefined,
    citations: typeof p.citationCount === 'number' ? p.citationCount : undefined,
    influentialCitations: typeof p.influentialCitationCount === 'number' ? p.influentialCitationCount : undefined,
  };
}

export async function searchSemanticScholar(query: string, signal?: AbortSignal): Promise<AcademicPaper[]> {
  const limits = getActiveLimits();
  const data = await s2Fetch(
    `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${limits.s2Limit}&fields=title,abstract,year,authors,url,externalIds,venue,citationCount,influentialCitationCount`,
    signal
  );
  return (data.data || []).filter((p: any) => p.abstract).map(mapS2Paper);
}

/** Resolve a paper by DOI via Semantic Scholar structured metadata. */
export async function resolvePaperViaDoi(doi: string, signal?: AbortSignal): Promise<AcademicPaper | null> {
  try {
    const p = await s2Fetch(
      `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=title,abstract,year,authors,url,externalIds,venue,citationCount,influentialCitationCount`,
      signal
    );
    if (!p?.title) return null;
    const paper = mapS2Paper(p);
    return paper.abstract ? paper : null;
  } catch {
    return null;
  }
}

async function resolveOpenAlexPdfUrl(
  doi: string,
  signal?: AbortSignal
): Promise<{ pdfUrl: string; title?: string } | null> {
  try {
    const res = await fetch(
      `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`,
      { signal: apiSignal(signal), headers: { 'Accept': 'application/json' } }
    );
    if (!res.ok) return null;
    const w = await res.json();
    const title = w?.title || w?.display_name || undefined;
    const locs: any[] = Array.isArray(w?.locations) ? w.locations : [];
    const pdfs = locs
      .map(l => l?.pdf_url)
      .filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u) && !CLOUDFLARE_GATED.test(u));
    const pick = pdfs.find(u => /arxiv\.org/i.test(u)) || pdfs[0];
    return pick ? { pdfUrl: pick, title } : null;
  } catch {
    return null;
  }
}

async function resolveS2OpenAccessPdfUrl(
  doi: string,
  signal?: AbortSignal
): Promise<{ pdfUrl: string; title?: string } | null> {
  try {
    const p = await s2Fetch(
      `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=title,openAccessPdf,externalIds`,
      signal
    );
    const arx = p?.externalIds?.ArXiv;
    if (arx) return { pdfUrl: `https://arxiv.org/pdf/${arx}`, title: p?.title };
    const pdf = p?.openAccessPdf?.url;
    if (typeof pdf === 'string' && /^https?:\/\//.test(pdf) && !CLOUDFLARE_GATED.test(pdf)) {
      return { pdfUrl: pdf, title: p?.title };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve a DOI to a readable, non-Cloudflare-gated open-access full-text PDF
 * URL (OpenAlex all locations preferring arXiv, then Semantic Scholar).
 */
export async function resolveOpenAccessPdfUrl(
  doi: string,
  signal?: AbortSignal
): Promise<{ pdfUrl: string; title?: string } | null> {
  const fromOpenAlex = await resolveOpenAlexPdfUrl(doi, signal);
  if (fromOpenAlex) return fromOpenAlex;
  return resolveS2OpenAccessPdfUrl(doi, signal);
}

function extractCachedArxivBody(cachedMarkdown: string): string | null {
  // Strip the wrapper added by runAcademicAgent (# Title / ## Abstract / ## Full Paper)
  // so callers receive ONLY the raw PDF body and never duplicate headers.
  const marker = /\n## Full Paper\n+/;
  const match = marker.exec(cachedMarkdown);
  if (match) {
    const bodyOnly = cachedMarkdown.slice(match.index + match[0].length).trim();
    return bodyOnly.length >= 100 ? bodyOnly : null;
  }
  if (cachedMarkdown.length >= 400 && !cachedMarkdown.startsWith('# ')) {
    return cachedMarkdown;
  }
  return null;
}

/** Fetch the full text of an arXiv paper by parsing its PDF (with cache header stripping). */
export async function fetchArxivFullText(
  arxivId: string,
  signal?: AbortSignal,
  llmChatFn?: LlmChatFn
): Promise<string | null> {
  const absUrl = `https://arxiv.org/abs/${arxivId}`;
  const cached = await getPage(absUrl).catch(() => null);
  if (cached?.markdown) {
    const cachedBody = extractCachedArxivBody(cached.markdown);
    if (cachedBody) return cachedBody;
  }
  const pdfUrl = `https://arxiv.org/pdf/${arxivId}`;
  try {
    if (signal?.aborted) throwIfAborted(signal);
    const body = await pdfUrlToBody(pdfUrl, undefined, true);
    const textOnly = body.replace(/## Page \d+\n\n\*\(no extractable text\)\*/g, '').trim();
    if (textOnly.length < 100) return null;
    if (llmChatFn && isGarbledPdf(body)) {
      try {
        const cleaned = await cleanPdfText(body, llmChatFn);
        return buildCleanedPdfDoc(cleaned, body);
      } catch { /* fall through to raw body */ }
    }
    return body;
  } catch {
    return null;
  }
}

/** Build a scrapeable page from paper metadata when the real page is blocked. */
export function paperToParsedPage(p: AcademicPaper): ParsedPage {
  const md = `# ${p.title}\n\n**Authors:** ${p.authors || 'Unknown'}${p.year ? ` (${p.year})` : ''}${p.venue ? `\n**Venue:** ${p.venue}` : ''}\n\n## Abstract\n\n${p.abstract}`;
  return { title: p.title, markdown: md, wordCount: md.split(/\s+/).filter(Boolean).length };
}

async function recoverFromOpenAccessPdf(
  doi: string,
  url: string,
  signal?: AbortSignal
): Promise<ParsedPage | null> {
  const oa = await resolveOpenAccessPdfUrl(doi, signal);
  if (!oa || CLOUDFLARE_GATED.test(oa.pdfUrl)) return null;
  try {
    const arxivId = extractArxivId(oa.pdfUrl);
    const body = arxivId
      ? await fetchArxivFullText(arxivId, signal)
      : await pdfUrlToBody(oa.pdfUrl, undefined, true);
    if (!body || body.trim().length <= 400) return null;
    crumb('scrape', 'oa recovered', { doi, host: oa.pdfUrl.slice(0, 60) });
    const title = oa.title || body.match(/^#\s*(.+)$/m)?.[1]?.trim() || url;
    return { title, markdown: body, wordCount: body.split(/\s+/).filter(Boolean).length };
  } catch {
    crumb('scrape', 'oa recover failed', { doi });
    return null;
  }
}

/** Recover a blocked/paywalled DOI page: prefer open-access PDF, fall back to abstract metadata. */
export async function recoverViaDoi(doi: string, url: string, signal?: AbortSignal): Promise<ParsedPage | null> {
  const fullTextPage = await recoverFromOpenAccessPdf(doi, url, signal);
  if (fullTextPage) return fullTextPage;
  const paper = await resolvePaperViaDoi(doi, signal);
  return paper ? paperToParsedPage(paper) : null;
}

/** CrossRef journal article search (keyless). */
export async function searchCrossRef(query: string, rows: number, signal?: AbortSignal): Promise<AcademicPaper[]> {
  if (rows <= 0) return [];
  const response = assertFetchOk(
    await fetch(
      `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${rows}&filter=type:journal-article&select=title,abstract,author,issued,DOI,container-title,URL,is-referenced-by-count`,
      { signal: apiSignal(signal), headers: { 'Accept': 'application/json' } }
    ),
    'CrossRef'
  );
  const data = await response.json();
  const items: any[] = data?.message?.items || [];
  return items
    .filter(it => it.abstract && (it.title || [])[0])
    .map(it => ({
      title: it.title[0],
      abstract: String(it.abstract).replace(/<\/?jats:[^>]*>/g, '').replace(/<[^>]+>/g, '').trim(),
      year: String(it.issued?.['date-parts']?.[0]?.[0] || ''),
      authors: (it.author || []).map((a: any) => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean).join(', '),
      url: it.DOI ? `https://doi.org/${it.DOI}` : (it.URL || ''),
      venue: (it['container-title'] || [])[0],
      doi: it.DOI,
      citations: typeof it['is-referenced-by-count'] === 'number' ? it['is-referenced-by-count'] : undefined,
    }))
    .filter(p => p.abstract.length > 80);
}

/** HuggingFace papers search (public endpoint, keyless). */
export async function searchHuggingFacePapers(query: string, signal?: AbortSignal): Promise<AcademicPaper[]> {
  const limits = getActiveLimits();
  const response = assertFetchOk(
    await fetch(`https://huggingface.co/api/papers/search?q=${encodeURIComponent(query)}`, { signal: apiSignal(signal) }),
    'HuggingFace'
  );
  const data = await response.json();
  const items = Array.isArray(data) ? data : [];
  return items.slice(0, limits.hfLimit).map((item: any) => {
    const p = item.paper || item;
    return {
      title: p.title || 'Untitled',
      abstract: p.summary || p.abstract || '',
      year: (p.publishedAt || '').slice(0, 4),
      authors: (p.authors || []).map((a: any) => a.name || a.user || '').filter(Boolean).join(', '),
      url: p.id ? `https://huggingface.co/papers/${p.id}` : '',
    };
  }).filter((p: AcademicPaper) => p.abstract);
}

/** OpenAlex works search sorted by citations (keyless). */
export async function searchOpenAlex(query: string, rows: number, signal?: AbortSignal): Promise<AcademicPaper[]> {
  if (rows <= 0) return [];
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}`
    + `&filter=has_abstract:true&sort=cited_by_count:desc&per-page=${Math.min(rows, 25)}`
    + `&select=id,doi,display_name,publication_year,cited_by_count,abstract_inverted_index,authorships,primary_location,host_venue`;
  const response = assertFetchOk(
    await fetch(url, { signal: apiSignal(signal), headers: { 'Accept': 'application/json' } }),
    'OpenAlex'
  );
  const data = await response.json();
  const works: any[] = Array.isArray(data?.results) ? data.results : [];
  const out: AcademicPaper[] = [];
  for (const w of works) {
    const p = openAlexWorkToPaper(w);
    if (!p) continue;
    out.push({
      title: p.title, abstract: p.abstract, year: p.year, authors: p.authors,
      venue: p.venue, doi: p.doi, citations: p.citations,
      url: p.doi ? `https://doi.org/${p.doi}` : (typeof w.id === 'string' ? w.id : ''),
    });
  }
  return out;
}

/** PubMed (NCBI E-utilities) biomedical search (keyless). */
export async function searchPubMed(query: string, rows: number, signal?: AbortSignal): Promise<AcademicPaper[]> {
  if (rows <= 0) return [];
  const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
  const searchResp = assertFetchOk(
    await fetch(
      `${base}/esearch.fcgi?db=pubmed&retmode=json&sort=relevance&retmax=${Math.min(rows, 20)}&term=${encodeURIComponent(query)}`,
      { signal: apiSignal(signal) }
    ),
    'PubMed esearch'
  );
  const ids = parsePubMedIds(await searchResp.json());
  if (ids.length === 0) return [];

  const fetchResp = assertFetchOk(
    await fetch(
      `${base}/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(',')}`,
      { signal: apiSignal(signal) }
    ),
    'PubMed efetch'
  );
  const xml = await fetchResp.text();
  return parsePubMedArticles(xml).map(p => ({
    title: p.title, abstract: p.abstract, year: p.year, authors: p.authors,
    venue: p.venue, doi: p.doi, citations: undefined,
    url: p.doi ? `https://doi.org/${p.doi}` : (p.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${p.pmid}/` : ''),
  }));
}
