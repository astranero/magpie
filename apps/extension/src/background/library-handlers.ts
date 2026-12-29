// ─────────────────────────────────────────────
// Library + recall query handlers
// ─────────────────────────────────────────────
// Extracted from service-worker.ts. Depend only on lib functions (db,
// vector-store, doc-meta-index) — no shared worker state. Guarded by
// e2e/capture.spec.ts (search → open → highlight).

import { listDocuments, getProject, linkDocumentToProject, getChunksForDocs } from '../lib/db';
import type { Chunk, StoredDocument } from '../lib/db';
import { searchLibrary, resetSessionIndex } from '../lib/vector-store';
import { buildDocMeta, scoreDocsByMetadata, rrfFuse } from '../lib/doc-meta-index';

interface LexicalHit { docId: string; anchorId: string; snippet: string }

/** Cap on the semantic pass — see handleSearchLibrary. */
const SEMANTIC_SEARCH_TIMEOUT_MS = 6000;

function rankLexicalDocs(
  docs: StoredDocument[],
  q: string,
  words: string[],
  limit: number
): StoredDocument[] {
  const exactMatches: StoredDocument[] = [];
  const allWordsMatches: StoredDocument[] = [];
  for (const d of docs) {
    const c = (d.content || '').toLowerCase();
    if (c.includes(q)) {
      exactMatches.push(d);
    } else if (words.length > 1 && words.every(w => c.includes(w))) {
      allWordsMatches.push(d);
    }
  }
  return [...exactMatches, ...allWordsMatches].slice(0, limit);
}

/**
 * Embedding-free literal pass: documents whose text actually contains the
 * query — exact phrase first, then all-words-present. Runs against stored
 * content and chunks, so it answers instantly and, crucially, works before the
 * embedding model has finished loading (or when it fails entirely). Semantic
 * search alone used to miss a phrase the user could see in their own document.
 */
async function lexicalSearch(
  query: string,
  limit: number,
  preloadedDocs?: StoredDocument[]
): Promise<LexicalHit[]> {
  const q = query.toLowerCase();
  const words = q.split(/\s+/).filter(w => w.length > 2);
  const docs = preloadedDocs ?? await listDocuments();

  const matched = rankLexicalDocs(docs, q, words, limit);
  if (matched.length === 0) return [];

  // Locate the matching chunk so click-through still lands on the passage
  // rather than dumping the reader at the top of the document.
  const chunks = await getChunksForDocs(matched.map(d => d.id)).catch(() => [] as Chunk[]);
  const byDoc = new Map<string, Chunk[]>();
  for (const c of chunks) {
    if (!byDoc.has(c.docId)) byDoc.set(c.docId, []);
    byDoc.get(c.docId)!.push(c);
  }

  return matched.map(d => {
    const cs = byDoc.get(d.id) || [];
    const hit = cs.find(c => (c.text || '').toLowerCase().includes(q))
      ?? cs.find(c => words.length > 0 && words.every(w => (c.text || '').toLowerCase().includes(w)));
    const source = hit?.text || d.content || '';
    const normalized = source.replace(/\s+/g, ' ').trim();
    const at = normalized.toLowerCase().indexOf(q);
    const from = at >= 0 ? Math.max(0, at - 60) : 0;
    return {
      docId: d.id,
      anchorId: hit?.anchorId || '',
      snippet: normalized.slice(from, from + 220),
    };
  });
}

/**
 * Search across the whole library (every stored document). Returns one hit per
 * document — best-matching chunk's snippet + anchor for click-through-to-
 * highlight — joined with document metadata.
 *
 * Hybrid by design: a literal pass runs alongside the semantic one and its hits
 * rank first. An exact phrase the user can see in their own document must never
 * miss, and it must not depend on the embedding model being warm.
 */
/**
 * Bound semantic search against cold-embedder stalls and runtime errors so
 * library search and /recall always degrade gracefully to lexical/metadata hits.
 */
async function boundedSemanticSearch(query: string, limit: number): Promise<LexicalHit[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      searchLibrary(query, limit).catch(() => [] as LexicalHit[]),
      new Promise<LexicalHit[]>(resolve => {
        timer = setTimeout(() => resolve([]), SEMANTIC_SEARCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleSearchLibrary(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const query = String(request.query || '').trim();
  if (query.length < 3) return { results: [] };

  const docsPromise = listDocuments();
  const [docs, lexical, semantic] = await Promise.all([
    docsPromise.catch(() => [] as StoredDocument[]),
    docsPromise.then(d => lexicalSearch(query, 10, d)).catch(() => [] as LexicalHit[]),
    boundedSemanticSearch(query, 10),
  ]);

  const seen = new Set<string>();
  const merged = [...lexical, ...semantic].filter(h => {
    if (seen.has(h.docId)) return false;
    seen.add(h.docId);
    return true;
  }).slice(0, 10);
  if (merged.length === 0) return { results: [] };

  const byId = new Map(docs.map(d => [d.id, d]));
  const results = merged
    .map(h => {
      const doc = byId.get(h.docId);
      if (!doc) return null;
      return {
        id: doc.id,
        title: doc.title,
        url: doc.url,
        capturedAt: doc.capturedAt,
        wordCount: doc.wordCount,
        snippet: h.snippet,
        anchorId: h.anchorId
      };
    })
    .filter(Boolean);
  return { results };
}

/**
 * /recall: pull relevant Global Lore docs into the active workspace. Ranks
 * by metadata (fast, embedding-free) fused with content hybrid search (RRF),
 * links the top matches not already in the project, returns what was linked.
 */
export async function handleRecallDocs(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const query = String(request.query || '').trim();
  const projectId = String(request.projectId || '');
  if (query.length < 2 || !projectId) return { linked: [], considered: 0 };

  const [allDocs, project] = await Promise.all([listDocuments(), getProject(projectId)]);
  if (!project) return { linked: [], considered: 0 };
  const linkedSet = new Set(project.documentIds || []);
  const titleById = new Map(allDocs.map(d => [d.id, d.title]));

  // Metadata ranking (all docs) + content ranking (bounded library search)
  const metas = allDocs.map(d => buildDocMeta(d));
  const metaRanked = scoreDocsByMetadata(query, metas).map(m => m.docId);
  const contentHits = await boundedSemanticSearch(query, 20);
  const contentRanked = contentHits.map(h => h.docId);
  const snippetByDoc = new Map(contentHits.map(h => [h.docId, h.snippet]));

  const fused = rrfFuse([metaRanked, contentRanked])
    .filter(id => titleById.has(id) && !linkedSet.has(id))
    .slice(0, 5);

  const linked: Array<{ id: string; title: string; snippet: string }> = [];
  for (const id of fused) {
    await linkDocumentToProject(projectId, id);
    linked.push({ id, title: titleById.get(id) || 'Untitled', snippet: snippetByDoc.get(id) || '' });
  }
  if (linked.length > 0) resetSessionIndex(projectId); // pick up new chunks
  return { linked, considered: metaRanked.length + contentRanked.length };
}
