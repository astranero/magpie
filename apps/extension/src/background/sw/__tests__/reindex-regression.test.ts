import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  getDocumentCount: vi.fn(),
  listDocumentIds: vi.fn(),
  getChunksForDoc: vi.fn(),
  replaceChunksForDoc: vi.fn(),
  chunkDocument: vi.fn(),
  makeDocShortId: vi.fn((id: string) => id.slice(0, 6)),
  needsReembed: vi.fn(),
  resetAllSessionIndexes: vi.fn(),
  sendToOffscreen: vi.fn(),
  crumb: vi.fn(),
}));

vi.mock('../../../lib/db', () => ({
  getDocument: mocks.getDocument,
  getDocumentCount: mocks.getDocumentCount,
  listDocumentIds: mocks.listDocumentIds,
  getChunksForDoc: mocks.getChunksForDoc,
  replaceChunksForDoc: mocks.replaceChunksForDoc,
}));

vi.mock('../../../lib/chunker', () => ({
  chunkDocument: mocks.chunkDocument,
  makeDocShortId: mocks.makeDocShortId,
}));

vi.mock('../../../lib/reindex-helper', () => ({
  needsReembed: mocks.needsReembed,
}));

vi.mock('../../../lib/vector-store', () => ({
  resetAllSessionIndexes: mocks.resetAllSessionIndexes,
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: mocks.sendToOffscreen,
}));

vi.mock('../../../lib/crash-log', () => ({
  crumb: mocks.crumb,
}));

import { checkEmbeddingModelMigration, handleReindexLibrary, runReindexPass } from '../reindex';

describe('reindex regression guards', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  const originalBroadcastChannel = g.BroadcastChannel;
  let storageData: Record<string, unknown>;
  let postedMessages: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.clearAllMocks();
    storageData = {};
    postedMessages = [];

    g.BroadcastChannel = class {
      postMessage(msg: Record<string, unknown>) {
        postedMessages.push(msg);
      }
      close() {}
    };

    g.chrome = {
      runtime: {
        getPlatformInfo: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({})),
      },
      storage: {
        local: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (k in storageData) out[k] = storageData[k];
            }
            return out;
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          }),
        },
      },
    };

    mocks.getDocumentCount.mockResolvedValue(0);
    mocks.listDocumentIds.mockResolvedValue([]);
    mocks.getDocument.mockResolvedValue(undefined);
    mocks.chunkDocument.mockImplementation(({ docShortId, content }: { docShortId: string; content: string }) => [
      { anchorId: `${docShortId}-1`, text: content },
    ]);
    mocks.getChunksForDoc.mockResolvedValue([]);
    mocks.needsReembed.mockImplementation((_existing: unknown, _raw: unknown, force: boolean) => force);
    mocks.sendToOffscreen.mockResolvedValue({ ok: true, embeddings: [new Array(384).fill(0.1)] });
    mocks.replaceChunksForDoc.mockResolvedValue(undefined);
  });

  afterEach(() => {
    g.chrome = originalChrome;
    g.BroadcastChannel = originalBroadcastChannel;
  });

  it('increments done and handles non-Error throws in catch block without aborting pass (FILE-40-FILE-40-1)', async () => {
    const docsById = new Map([
      ['doc-1', { id: 'doc-1', title: 'Doc 1', content: 'alpha' }],
      ['doc-2', { id: 'doc-2', title: 'Doc 2', content: 'beta' }],
      ['doc-3', { id: 'doc-3', title: 'Doc 3', content: 'gamma' }],
    ]);
    mocks.listDocumentIds.mockResolvedValue(['doc-1', 'doc-2', 'doc-3']);
    mocks.getDocument.mockImplementation(async (id: string) => docsById.get(id));
    mocks.getChunksForDoc
      .mockRejectedValueOnce(null)
      .mockRejectedValueOnce(new Error('IDB transaction failed'))
      .mockResolvedValueOnce([]);
    mocks.needsReembed.mockReturnValue(true);

    const res = await runReindexPass(false);

    expect(res).toEqual({ done: 3, skipped: 0, failed: 2, total: 3 });
    expect(mocks.resetAllSessionIndexes).toHaveBeenCalledTimes(1);

    const progress = postedMessages.filter((m) => m.type === 'reindex-progress');
    expect(progress).toEqual([
      { type: 'reindex-progress', done: 1, total: 3, title: 'Doc 1', error: 'null' },
      { type: 'reindex-progress', done: 2, total: 3, title: 'Doc 2', error: 'IDB transaction failed' },
      { type: 'reindex-progress', done: 3, total: 3, title: 'Doc 3' },
    ]);
    expect(postedMessages.at(-1)).toEqual({
      type: 'reindex-complete',
      done: 3,
      skipped: 0,
      failed: 2,
      total: 3,
    });
  });

  it('catches listDocumentIds() failure in handleReindexLibrary and notifies UI via BroadcastChannel (FILE-40-FILE-40-3)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.listDocumentIds.mockRejectedValueOnce(new Error('IndexedDB unavailable'));

      const startRes = await handleReindexLibrary({ force: false });
      expect(startRes).toEqual({ success: true, started: true });

      await new Promise((r) => setTimeout(r, 20));

      expect(postedMessages).toContainEqual({
        type: 'reindex-progress',
        done: 0,
        total: 0,
        title: 'Library',
        error: 'IndexedDB unavailable',
      });

      // reindexRunning must have been cleared so a subsequent pass can start
      mocks.listDocumentIds.mockResolvedValueOnce([]);
      const retryRes = await handleReindexLibrary({ force: false });
      expect(retryRes).toEqual({ success: true, started: true });
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('queues forced embedding-model migration when a non-forced re-index is active and runs it once finished (FILE-40-FILE-40-2)', async () => {
    let releaseFirstDoc!: (chunks: Array<unknown>) => void;
    const firstDocGate = new Promise<Array<unknown>>((res) => { releaseFirstDoc = res; });
    let markFirstDocStarted!: () => void;
    const firstDocStarted = new Promise<void>((res) => { markFirstDocStarted = res; });
    const doc = { id: 'doc-old', title: 'Old Model Doc', content: 'hello multilingual' };

    mocks.getDocumentCount.mockResolvedValue(1);
    mocks.listDocumentIds.mockResolvedValue([doc.id]);
    mocks.getDocument.mockResolvedValue(doc);
    mocks.getChunksForDoc
      .mockImplementationOnce(async () => {
        markFirstDocStarted();
        return firstDocGate;
      })
      .mockResolvedValue([{ anchorId: 'doc-ol-1', text: 'hello multilingual', embedding: new Array(384).fill(0.5) }]);

    // Non-forced pass starts and pauses mid-document
    const startRes = await handleReindexLibrary({ force: false });
    expect(startRes).toEqual({ success: true, started: true });
    await firstDocStarted;

    // Migration check fires while non-forced re-index is active
    await checkEmbeddingModelMigration();
    expect(storageData['vesper-embedding-model']).toBeUndefined();

    // Let the non-forced pass finish (skipping existing 384-dim chunks)
    releaseFirstDoc([{ anchorId: 'doc-ol-1', text: 'hello multilingual', embedding: new Array(384).fill(0.5) }]);

    // Wait for the queued forced migration pass to execute
    await vi.waitFor(() => {
      expect(storageData['vesper-embedding-model']).toBe('multilingual-e5-small');
    });

    // Verify a forced pass actually re-embedded the doc after the skipped non-forced pass
    expect(mocks.needsReembed).toHaveBeenCalledWith(expect.anything(), expect.anything(), false);
    expect(mocks.needsReembed).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
    expect(mocks.replaceChunksForDoc).toHaveBeenCalledTimes(1);
  });

  it('XC-03-XC-03-9: checkEmbeddingModelMigration uses getDocumentCount and runReindexPass loads one doc at a time', async () => {
    mocks.getDocumentCount.mockResolvedValueOnce(0);
    await checkEmbeddingModelMigration();
    expect(mocks.getDocumentCount).toHaveBeenCalledTimes(1);
    expect(mocks.listDocumentIds).not.toHaveBeenCalled();
    expect(mocks.getDocument).not.toHaveBeenCalled();
    expect(storageData['vesper-embedding-model']).toBe('multilingual-e5-small');

    // runReindexPass skips docs deleted between listDocumentIds and getDocument
    mocks.listDocumentIds.mockResolvedValueOnce(['doc-present', 'doc-deleted']);
    mocks.getDocument
      .mockResolvedValueOnce({ id: 'doc-present', title: 'Present', content: 'body' })
      .mockResolvedValueOnce(undefined);
    mocks.needsReembed.mockReturnValue(true);

    const res = await runReindexPass(false);
    expect(res).toEqual({ done: 2, skipped: 1, failed: 0, total: 2 });
    expect(mocks.getDocument).toHaveBeenNthCalledWith(1, 'doc-present');
    expect(mocks.getDocument).toHaveBeenNthCalledWith(2, 'doc-deleted');
  });
});
