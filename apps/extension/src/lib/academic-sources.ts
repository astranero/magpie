// ─────────────────────────────────────────────
// Parsing OpenAlex and PubMed responses
// ─────────────────────────────────────────────
// Pure parsers for OpenAlex inverted-index abstracts and PubMed efetch XML.

export interface ParsedPaper {
  title: string;
  abstract: string;
  year: string;
  authors: string;
  doi?: string;
  citations?: number;
  venue?: string;
  /** PubMed only. */
  pmid?: string;
}

const MAX_ABSTRACT_POS = 100_000;

function placeWordPositions(
  slots: Map<number, string>,
  word: string,
  positions: unknown
): void {
  if (!Array.isArray(positions)) return;
  for (const pos of positions) {
    if (!Number.isInteger(pos) || pos < 0 || pos > MAX_ABSTRACT_POS) continue;
    slots.set(pos, word);
  }
}

/**
 * OpenAlex ships an abstract as `abstract_inverted_index`: { word: [positions] }.
 * Rebuild the running text by placing each word at every position it occupies.
 */
export function reconstructOpenAlexAbstract(index: Record<string, number[]> | null | undefined): string {
  if (!index || typeof index !== 'object') return '';
  const slots = new Map<number, string>();
  for (const [word, positions] of Object.entries(index)) {
    placeWordPositions(slots, word, positions);
  }
  if (slots.size === 0) return '';
  const sortedPositions = Array.from(slots.keys()).sort((a, b) => a - b);
  return sortedPositions
    .map(pos => slots.get(pos)!)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOpenAlexAuthors(authorships: unknown): string {
  if (!Array.isArray(authorships)) return '';
  return authorships
    .map((a: any) => a?.author?.display_name)
    .filter((n: any): n is string => typeof n === 'string' && n.length > 0)
    .slice(0, 20)
    .join(', ');
}

function stripDoiPrefix(rawDoi: unknown): string | undefined {
  if (typeof rawDoi !== 'string') return undefined;
  const cleaned = rawDoi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  return cleaned || undefined;
}

function extractOpenAlexVenue(work: any): string | undefined {
  const venue = work.primary_location?.source?.display_name ?? work.host_venue?.display_name;
  return typeof venue === 'string' ? venue : undefined;
}

/** Map one OpenAlex `work` JSON object to a ParsedPaper, or null if unusable. */
export function openAlexWorkToPaper(work: any): ParsedPaper | null {
  if (!work || typeof work !== 'object') return null;
  const title = typeof work.display_name === 'string' ? work.display_name.trim() : '';
  const abstract = reconstructOpenAlexAbstract(work.abstract_inverted_index);
  if (!title || abstract.length < 80) return null;

  return {
    title,
    abstract,
    year: work.publication_year ? String(work.publication_year) : '',
    authors: extractOpenAlexAuthors(work.authorships),
    doi: stripDoiPrefix(work.doi),
    citations: typeof work.cited_by_count === 'number' ? work.cited_by_count : undefined,
    venue: extractOpenAlexVenue(work),
  };
}

// ── PubMed efetch XML ──

function safeFromCodePoint(digits: string, radix: number): string {
  const cp = parseInt(digits, radix);
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD';
  }
  return String.fromCodePoint(cp);
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeFromCodePoint(h, 16))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(d, 10))
    .replace(/&amp;/g, '&');
}

function stripTags(s: string): string {
  return decodeXmlEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const PUBMED_TAG_PATTERNS = {
  ArticleTitle: { open: /<ArticleTitle(?:\s[^>]*)?>/i, close: /<\/ArticleTitle>/i },
  PMID: { open: /<PMID(?:\s[^>]*)?>/i, close: /<\/PMID>/i },
  Title: { open: /<Title(?:\s[^>]*)?>/i, close: /<\/Title>/i },
  LastName: { open: /<LastName(?:\s[^>]*)?>/i, close: /<\/LastName>/i },
  ForeName: { open: /<ForeName(?:\s[^>]*)?>/i, close: /<\/ForeName>/i },
  Initials: { open: /<Initials(?:\s[^>]*)?>/i, close: /<\/Initials>/i },
} as const;

type PubMedTag = keyof typeof PUBMED_TAG_PATTERNS;

function firstMatch(xml: string, tag: PubMedTag): string {
  const { open, close } = PUBMED_TAG_PATTERNS[tag];
  const openMatch = open.exec(xml);
  if (!openMatch) return '';
  const tail = xml.slice(openMatch.index + openMatch[0].length);
  const closeMatch = close.exec(tail);
  if (!closeMatch) return '';
  return stripTags(tail.slice(0, closeMatch.index));
}

function extractPubMedAbstract(art: string): string {
  const parts: string[] = [];
  const absRe = /<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/gi;
  let m: RegExpExecArray | null;
  while ((m = absRe.exec(art)) !== null) {
    const label = m[1].match(/Label="([^"]+)"/i)?.[1];
    const text = stripTags(m[2]);
    if (text) parts.push(label ? `${label}: ${text}` : text);
  }
  return parts.join(' ');
}

function extractPubMedAuthors(art: string): string {
  return (art.match(/<Author[^>]*>[\s\S]*?<\/Author>/gi) || [])
    .map(a => {
      const last = firstMatch(a, 'LastName');
      const fore = firstMatch(a, 'ForeName') || firstMatch(a, 'Initials');
      return [fore, last].filter(Boolean).join(' ');
    })
    .filter(Boolean)
    .slice(0, 20)
    .join(', ');
}

function extractPubMedYear(art: string): string {
  return art.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/i)?.[1]
    ?? art.match(/<Year>(\d{4})<\/Year>/i)?.[1]
    ?? '';
}

function stripReferenceLists(xml: string): string {
  const tagRe = /<\/?ReferenceList(?:\s[^>]*)?>/gi;
  let depth = 0;
  let lastOut = 0;
  let out = '';
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const isClose = m[0][1] === '/';
    if (!isClose) {
      if (depth === 0) out += xml.slice(lastOut, m.index);
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) lastOut = tagRe.lastIndex;
    }
  }
  return depth === 0 ? out + xml.slice(lastOut) : out;
}

function extractPubMedDoi(art: string): string | undefined {
  const withoutRefs = stripReferenceLists(art);
  const doi = withoutRefs.match(/<ArticleId\s+IdType="doi">([^<]+)<\/ArticleId>/i)?.[1]?.trim();
  return doi || undefined;
}

function parseSinglePubMedArticle(art: string): ParsedPaper | null {
  const title = firstMatch(art, 'ArticleTitle');
  if (!title) return null;

  const abstract = extractPubMedAbstract(art);
  if (abstract.length < 80) return null;

  const pmid = firstMatch(art, 'PMID');
  const doi = extractPubMedDoi(art);
  const venue = firstMatch(art, 'Title');

  return {
    title,
    abstract,
    year: extractPubMedYear(art),
    authors: extractPubMedAuthors(art),
    doi,
    pmid: pmid || undefined,
    venue: venue || undefined,
  };
}

/**
 * Parse a PubMed efetch XML payload into papers. Multi-section abstracts
 * are joined with their labels; papers with no abstract are dropped.
 */
export function parsePubMedArticles(xml: string): ParsedPaper[] {
  const out: ParsedPaper[] = [];
  const articles = (xml || '').match(/<PubmedArticle[\s\S]*?<\/PubmedArticle>/gi) || [];
  for (const art of articles) {
    const parsed = parseSinglePubMedArticle(art);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Pull the PMID list out of an esearch response (JSON). */
export function parsePubMedIds(json: any): string[] {
  const ids = json?.esearchresult?.idlist;
  return Array.isArray(ids) ? ids.filter((x: any): x is string => typeof x === 'string') : [];
}
