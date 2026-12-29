import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Chunk, StoredDocument } from '../db';

const mockDocs: StoredDocument[] = [];
const mockChunks = new Map<string, Chunk[]>();

vi.mock('../db', () => ({
  isPrimaryCapture: (d: StoredDocument) => d.isResearchSource !== true,
  listDocuments: vi.fn(async () => mockDocs),
  getChunksForDocs: vi.fn(async (ids: string[]) => ids.flatMap((id) => mockChunks.get(id) || [])),
}));

vi.mock('../offscreen-client', () => ({
  sendToOffscreen: vi.fn(async () => ({ ok: false })),
}));

import {
  addChunksToVectorStore,
  searchSessionChunks,
  resetSessionIndex,
  getSessionChunkCount,
  MAX_SESSION_CHUNKS,
} from '../vector-store';

function makeChunks(docId: string, count: number, textPrefix: string): Chunk[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${docId}-c-${i}`,
    docId,
    chunkIndex: i,
    text: `${textPrefix} quantum chromodynamics detail ${i}`,
    heading: 'Section',
    sectionPath: 'Section',
    paragraphIndex: i,
    anchorId: `${docId}.s0.p${i}`,
    charStart: 0,
    charEnd: 40,
  }));
}

describe('vector-store concurrency & research-source rehydration', () => {
  beforeEach(() => {
    mockDocs.length = 0;
    mockChunks.clear();
    resetSessionIndex('proj-concurrency');
    resetSessionIndex('proj-rehydrate');
  });

  it('atomically enforces MAX_SESSION_CHUNKS across concurrent addChunksToVectorStore calls', async () => {
    // Launch 8 concurrent adds of 500 chunks each (= 4000 total > MAX_SESSION_CHUNKS 3000)
    const adds = Array.from({ length: 8 }, (_, idx) =>
      addChunksToVectorStore('proj-concurrency', makeChunks(`d${idx}`, 500, `batch${idx}`))
    );
    await Promise.all(adds);
    expect(getSessionChunkCount('proj-concurrency')).toBeLessThanOrEqual(MAX_SESSION_CHUNKS);
    expect(getSessionChunkCount('proj-concurrency')).toBe(MAX_SESSION_CHUNKS);
  });

  it('rehydrates isResearchSource docs when explicitly requested via filterDocIds/priorityDocIds, but keeps default chat clean', async () => {
    const primaryDoc: StoredDocument = {
      id: 'primary-1',
      title: 'Primary Note',
      url: 'https://example.com/note',
      content: 'Primary alpha note',
      capturedAt: new Date().toISOString(),
      wordCount: 10,
      syncedToDrive: false,
      enabled: true,
    };
    const researchDoc: StoredDocument = {
      id: 'research-1',
      title: 'Scraped Paper',
      url: 'https://arxiv.org/abs/2501.00001',
      content: 'Unique zetaspectrum finding',
      capturedAt: new Date().toISOString(),
      wordCount: 10,
      syncedToDrive: false,
      enabled: true,
      isResearchSource: true,
    };
    mockDocs.push(primaryDoc, researchDoc);
    mockChunks.set('primary-1', [{
      id: 'p1-0', docId: 'primary-1', chunkIndex: 0,
      text: 'Primary alpha note about gardening',
      heading: 'Garden', sectionPath: 'Garden', paragraphIndex: 0,
      anchorId: 'p1.s0.p0', charStart: 0, charEnd: 34,
    }]);
    mockChunks.set('research-1', [{
      id: 'r1-0', docId: 'research-1', chunkIndex: 0,
      text: 'Unique zetaspectrum superconducting transition at 12K',
      heading: 'Results', sectionPath: 'Results', paragraphIndex: 0,
      anchorId: 'r1.s0.p0', charStart: 0, charEnd: 53,
    }]);

    // Default chat search (no filterDocIds) should NOT pull in raw isResearchSource docs
    const defaultHits = await searchSessionChunks('proj-rehydrate', 'zetaspectrum', 5);
    expect(defaultHits.some(c => c.docId === 'research-1')).toBe(false);

    // Explicit filterDocIds (deep research cross-stage retrieval after SW restart) MUST rehydrate it!
    const researchHits = await searchSessionChunks('proj-rehydrate', 'zetaspectrum', 5, ['research-1'], {
      priorityDocIds: ['research-1'],
    });
    expect(researchHits.some(c => c.docId === 'research-1')).toBe(true);

    // Concurrent rehydration callers requesting the same research doc must NOT throw duplicate Orama ID errors
    resetSessionIndex('proj-rehydrate');
    const [h1, h2, h3] = await Promise.all([
      searchSessionChunks('proj-rehydrate', 'zetaspectrum', 5),
      searchSessionChunks('proj-rehydrate', 'zetaspectrum', 5, ['research-1'], { priorityDocIds: ['research-1'] }),
      searchSessionChunks('proj-rehydrate', 'zetaspectrum', 5, ['research-1'], { priorityDocIds: ['research-1'] }),
    ]);
    expect(h1).toBeDefined();
    expect(h2.some(c => c.docId === 'research-1')).toBe(true);
    expect(h3.some(c => c.docId === 'research-1')).toBe(true);
  });
});
