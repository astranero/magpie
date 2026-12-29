import { describe, expect, it } from 'vitest';
import type { LocalDocument } from '../../types';
import {
  advanceHydratedLru,
  applyHydratedDocUpdate,
  stripToFrontmatter,
} from '../useWorkspaceData';

function makeDoc(id: string, content: string): LocalDocument {
  return {
    id,
    title: `Doc ${id}`,
    url: `https://example.com/${id}`,
    wordCount: 250,
    capturedAt: '2026-01-01T00:00:00.000Z',
    syncedToDrive: false,
    content,
  };
}

describe('globalDocuments hydration LRU (FILE-44-01)', () => {
  it('preserves all global documents without truncating to 5 when opening a doc', () => {
    const initial = Array.from({ length: 8 }, (_, i) =>
      makeDoc(`d${i + 1}`, `---\ntags: [notes]\n---`)
    );
    const fullDoc = makeDoc('d2', `---\ntags: [notes]\n---\n\nFull body for d2`);

    const { nextLru, evicted } = advanceHydratedLru([], fullDoc.id);
    const updated = applyHydratedDocUpdate(initial, fullDoc, evicted);

    expect(updated).toHaveLength(8);
    expect(updated.map((d) => d.id)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8']);
    expect(updated[1].content).toBe(fullDoc.content);
    expect(nextLru).toEqual(['d2']);
  });

  it('evicts only the body (keeping frontmatter and list entry) when more than 5 docs are hydrated', () => {
    let docs = Array.from({ length: 8 }, (_, i) =>
      makeDoc(`d${i + 1}`, `---\ntags: [research-source]\n---`)
    );
    let lru: string[] = [];

    for (let i = 1; i <= 6; i++) {
      const full = makeDoc(
        `d${i}`,
        `---\ntags: [research-source]\n---\n\nHuge body for document ${i}`
      );
      const step = advanceHydratedLru(lru, full.id);
      lru = step.nextLru;
      docs = applyHydratedDocUpdate(docs, full, step.evicted);
    }

    // All 8 documents must remain in globalDocuments!
    expect(docs).toHaveLength(8);
    expect(lru).toEqual(['d2', 'd3', 'd4', 'd5', 'd6']);

    // d1 was evicted from the 5-doc hydrated body cache: entry stays, frontmatter stays, body stripped
    expect(docs[0].id).toBe('d1');
    expect(docs[0].content).toBe('---\ntags: [research-source]\n---');
    expect(docs[0].content).not.toContain('Huge body');

    // d2..d6 still retain their full hydrated bodies
    for (let i = 2; i <= 6; i++) {
      expect(docs[i - 1].content).toContain(`Huge body for document ${i}`);
    }
  });

  it('appends a newly fetched doc not present in globalDocuments without dropping existing docs', () => {
    const initial = Array.from({ length: 6 }, (_, i) => makeDoc(`d${i + 1}`, ''));
    const extra = makeDoc('d99', 'Standalone body');

    const { evicted } = advanceHydratedLru([], extra.id);
    const updated = applyHydratedDocUpdate(initial, extra, evicted);

    expect(updated).toHaveLength(7);
    expect(updated[6]).toEqual(extra);
  });

  it('promotes a re-opened doc to MRU so it is not evicted next', () => {
    let lru = ['d1', 'd2', 'd3', 'd4', 'd5'];
    const reopen = advanceHydratedLru(lru, 'd1');
    expect(reopen.evicted.size).toBe(0);
    lru = reopen.nextLru;
    expect(lru).toEqual(['d2', 'd3', 'd4', 'd5', 'd1']);

    const next = advanceHydratedLru(lru, 'd6');
    expect(Array.from(next.evicted)).toEqual(['d2']);
    expect(next.nextLru).toEqual(['d3', 'd4', 'd5', 'd1', 'd6']);
  });

  it('stripToFrontmatter strips plain bodies to empty string and preserves YAML header', () => {
    expect(stripToFrontmatter('plain markdown body')).toBe('');
    expect(stripToFrontmatter('---\ntitle: Hi\ntags: [a]\n---\n\nBody text')).toBe(
      '---\ntitle: Hi\ntags: [a]\n---'
    );
  });
});
