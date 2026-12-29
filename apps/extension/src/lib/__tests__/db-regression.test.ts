// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BRAND } from '../brand';
import type { Chunk } from '../db-types';

const sendToOffscreenMock = vi.fn();

vi.mock('../offscreen-client', () => ({
  sendToOffscreen: (...args: unknown[]) => sendToOffscreenMock(...args),
}));

import {
  createProject,
  getProject,
  deleteProject,
  saveDocument,
  getDocument,
  listDocuments,
  listDocumentIds,
  findDocumentIds,
  deleteDocument,
  linkDocumentToProject,
  unlinkDocumentFromProject,
  deleteOrphanDocuments,
  saveDocImages,
  listDocImages,
  getChunksForDoc,
  getChunksForDocs,
  getAllChunks,
  replaceChunksForDoc,
  embedChunksForDoc,
  resumePendingEmbeds,
  updateDocumentContent,
  updateDocumentSync,
  getUnsyncedDocuments,
  getSyncStats,
  searchChunks,
} from '../db';
import { openDB } from '../db-core';
import { makeDocShortId } from '../chunker';

let uid = 0;
function makeChunk(text: string, idx = uid++): Omit<Chunk, 'id' | 'docId'> {
  return {
    chunkIndex: idx,
    text,
    heading: 'Section',
    sectionPath: 'Section',
    paragraphIndex: idx,
    anchorId: `d0.s0.p${idx}`,
    charStart: 0,
    charEnd: text.length,
  };
}

function makeDoc(url: string, title = 'Doc') {
  return {
    title,
    url,
    content: `# ${title}\n\nBody text.`,
    capturedAt: new Date().toISOString(),
    wordCount: 3,
    syncedToDrive: false,
  };
}

async function resetIndexedDb(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(BRAND.dbNameMain);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

describe('db.ts — project/document integrity, migrations, and concurrency', () => {
  beforeEach(async () => {
    uid = 0;
    sendToOffscreenMock.mockReset();
    sendToOffscreenMock.mockImplementation(async (msg: any) => {
      if (msg?.action === 'OFFSCREEN_GET_EMBEDDINGS') {
        return { ok: true, embeddings: (msg.texts as string[]).map(() => new Array(384).fill(0.25)) };
      }
      return { ok: false };
    });
    await resetIndexedDb();
  });

  it('deleteProject preserves shared documents linked to another project and reassigns doc.projectId', async () => {
    const p1 = await createProject('Project 1');
    const p2 = await createProject('Project 2');

    const { id: sharedId } = await saveDocument(makeDoc('https://shared.test/1', 'Shared'), [makeChunk('shared text')]);
    const { id: exclusiveId } = await saveDocument(makeDoc('https://only-p1.test/1', 'Exclusive'), [makeChunk('exclusive text')]);

    // Link shared doc to P2 first, then P1 so doc.projectId ends up as P1.
    await linkDocumentToProject(p2, sharedId);
    await linkDocumentToProject(p1, sharedId);
    await linkDocumentToProject(p1, exclusiveId);
    await saveDocImages(sharedId, [{ imgId: 'p1.1', blob: new Blob(['img']) }]);
    await saveDocImages(exclusiveId, [{ imgId: 'p1.1', blob: new Blob(['img2']) }]);

    await deleteProject(p1);

    // Exclusive document + chunks + images are removed.
    expect(await getDocument(exclusiveId)).toBeUndefined();
    expect(await getChunksForDoc(exclusiveId)).toEqual([]);
    expect(await listDocImages(exclusiveId)).toEqual([]);

    // Shared document + chunks + images survive and doc.projectId points to P2.
    const surviving = await getDocument(sharedId);
    expect(surviving).toBeDefined();
    expect(surviving?.projectId).toBe(p2);
    expect((await getChunksForDoc(sharedId)).length).toBe(1);
    expect((await listDocImages(sharedId)).length).toBe(1);
    expect((await listDocuments(p2)).map(d => d.id)).toEqual([sharedId]);
  });

  it('unlinkDocumentFromProject clears or reassigns stale doc.projectId so deleteProject does not delete unlinked docs', async () => {
    const p1 = await createProject('Alpha');
    const p2 = await createProject('Beta');

    const { id: singleDocId } = await saveDocument(makeDoc('https://unlink.test/single'), [makeChunk('single')]);
    await linkDocumentToProject(p1, singleDocId);
    expect((await getDocument(singleDocId))?.projectId).toBe(p1);

    await unlinkDocumentFromProject(p1, singleDocId);
    expect((await getProject(p1))?.documentIds).toEqual([]);
    expect((await getDocument(singleDocId))?.projectId).toBeUndefined();

    // Deleting P1 must NOT delete the previously unlinked document.
    await deleteProject(p1);
    expect(await getDocument(singleDocId)).toBeDefined();
    expect((await getChunksForDoc(singleDocId)).length).toBe(1);

    // When shared across two projects, unlinking from the primary project reassigns doc.projectId.
    const p3 = await createProject('Gamma');
    const { id: multiDocId } = await saveDocument(makeDoc('https://unlink.test/multi'), [makeChunk('multi')]);
    await linkDocumentToProject(p2, multiDocId);
    await linkDocumentToProject(p3, multiDocId);
    expect((await getDocument(multiDocId))?.projectId).toBe(p3);

    await unlinkDocumentFromProject(p3, multiDocId);
    expect((await getDocument(multiDocId))?.projectId).toBe(p2);
  });

  it('deleteDocument removes dangling document IDs from every Project.documentIds array', async () => {
    const p1 = await createProject('P1');
    const p2 = await createProject('P2');

    const { id: d1 } = await saveDocument(makeDoc('https://del.test/1'), [makeChunk('one')]);
    const { id: d2 } = await saveDocument(makeDoc('https://del.test/2'), [makeChunk('two')]);
    await linkDocumentToProject(p1, d1);
    await linkDocumentToProject(p1, d2);
    await linkDocumentToProject(p2, d1);

    await deleteDocument(d1);

    expect(await getDocument(d1)).toBeUndefined();
    expect((await getProject(p1))?.documentIds).toEqual([d2]);
    expect((await getProject(p2))?.documentIds).toEqual([]);
  });

  it('embedChunksForDoc and resumePendingEmbeds keep pendingEmbed when all embedding batches fail', async () => {
    const { id } = await saveDocument(
      makeDoc('https://fail-embed.test/1'),
      [makeChunk('first chunk'), makeChunk('second chunk')],
      { deferEmbed: true }
    );

    sendToOffscreenMock.mockRejectedValue(new Error('Offscreen timed out'));

    await expect(embedChunksForDoc(id)).rejects.toThrow(/Embedding failed/i);
    expect((await getDocument(id))?.pendingEmbed).toBe(true);
    expect((await getChunksForDoc(id)).every(c => !c.embedding)).toBe(true);

    // resumePendingEmbeds must not count the failed doc as done or clear pendingEmbed.
    const resumedFail = await resumePendingEmbeds();
    expect(resumedFail).toBe(0);
    expect((await getDocument(id))?.pendingEmbed).toBe(true);

    // Once offscreen recovers, retry succeeds and clears pendingEmbed.
    sendToOffscreenMock.mockImplementation(async (msg: any) => ({
      ok: true,
      embeddings: (msg.texts as string[]).map(() => new Array(384).fill(0.75)),
    }));
    const resumedOk = await resumePendingEmbeds();
    expect(resumedOk).toBe(1);
    expect((await getDocument(id))?.pendingEmbed).toBeUndefined();
    expect((await getChunksForDoc(id)).every(c => c.embedding?.length === 384)).toBe(true);
  });

  it('embedChunksForDoc does not overwrite chunks replaced by concurrent updateDocumentContent', async () => {
    const { id } = await saveDocument(
      makeDoc('https://race-update.test/1'),
      [makeChunk('raw transcript chunk')],
      { deferEmbed: true }
    );

    let markFirstStarted!: () => void;
    const firstEmbedStarted = new Promise<void>(r => { markFirstStarted = r; });
    let releaseFirstEmbed!: (val: unknown) => void;
    let callCount = 0;
    sendToOffscreenMock.mockImplementation((msg: any) => {
      callCount++;
      if (callCount === 1) {
        markFirstStarted();
        return new Promise(r => { releaseFirstEmbed = r; });
      }
      return Promise.resolve({
        ok: true,
        embeddings: (msg.texts as string[]).map(() => new Array(384).fill(0.9)),
      });
    });

    const staleEmbedPromise = embedChunksForDoc(id);
    await firstEmbedStarted;

    // Concurrent synthesis replaces document content & chunks.
    await updateDocumentContent(id, '# Synthesized\n\nClean notes.', [makeChunk('synthesized chunk', 0)]);

    // Now the stale raw-transcript embed finishes — it must NOT clobber synthesized chunks.
    releaseFirstEmbed({ ok: true, embeddings: [new Array(384).fill(0.1)] });
    const result = await staleEmbedPromise;
    expect(result).toEqual([]);

    const finalChunks = await getChunksForDoc(id);
    expect(finalChunks.length).toBe(1);
    expect(finalChunks[0].text).toBe('synthesized chunk');
  });

  it('embedChunksForDoc and replaceChunksForDoc never write orphan chunks after concurrent deleteDocument', async () => {
    const { id } = await saveDocument(
      makeDoc('https://race-delete.test/1'),
      [makeChunk('to be deleted')],
      { deferEmbed: true }
    );

    let markEmbedStarted!: () => void;
    const embedStarted = new Promise<void>(r => { markEmbedStarted = r; });
    let releaseEmbed!: (val: unknown) => void;
    sendToOffscreenMock.mockImplementation(() => {
      markEmbedStarted();
      return new Promise(r => { releaseEmbed = r; });
    });

    const pendingEmbed = embedChunksForDoc(id);
    await embedStarted;

    await deleteDocument(id);
    releaseEmbed({ ok: true, embeddings: [new Array(384).fill(0.3)] });

    expect(await pendingEmbed).toEqual([]);
    expect(await getChunksForDoc(id)).toEqual([]);

    // Direct replaceChunksForDoc on a deleted doc (e.g. background reindex) must also abort cleanly.
    const replaced = await replaceChunksForDoc(id, [makeChunk('ghost reindex chunk', 0)]);
    expect(replaced).toEqual([]);
    expect(await getAllChunks()).toEqual([]);
  });

  it('deleteOrphanDocuments cleans orphaned chunks and docImages whose parent doc is missing', async () => {
    const p1 = await createProject('Active');
    const { id: keptId } = await saveDocument(makeDoc('https://orphan.test/kept'), [makeChunk('kept chunk')]);
    await linkDocumentToProject(p1, keptId);
    await saveDocImages(keptId, [{ imgId: 'p1.1', blob: new Blob(['kept']) }]);

    // Inject dangling chunk + docImage referencing a non-existent docId directly into IndexedDB.
    const ghostDocId = 'ghost-doc-missing';
    await saveDocImages(ghostDocId, [{ imgId: 'p1.1', blob: new Blob(['ghost']) }]);
    await new Promise<void>((resolve, reject) => {
      const openReq = indexedDB.open(BRAND.dbNameMain);
      openReq.onsuccess = () => {
        const db = openReq.result;
        const t = db.transaction('chunks', 'readwrite');
        t.objectStore('chunks').put({
          id: 'ghost-chunk-1',
          docId: ghostDocId,
          chunkIndex: 0,
          text: 'orphan chunk',
          heading: 'H',
          sectionPath: 'H',
          paragraphIndex: 0,
          anchorId: 'dghost1.s0.p0',
          charStart: 0,
          charEnd: 12,
        });
        t.oncomplete = () => { db.close(); resolve(); };
        t.onerror = () => reject(t.error);
      };
      openReq.onerror = () => reject(openReq.error);
    });

    const deletedDocs = await deleteOrphanDocuments();
    expect(deletedDocs).toBe(0);
    expect(await getChunksForDoc(ghostDocId)).toEqual([]);
    expect(await listDocImages(ghostDocId)).toEqual([]);
    // Linked document and its records remain intact.
    expect((await getChunksForDoc(keptId)).length).toBe(1);
    expect((await listDocImages(keptId)).length).toBe(1);
  });

  it('v2-to-v5 migration populates Project.documentIds so migrated docs remain visible and safe from orphan cleanup', async () => {
    // Seed a legacy v2 schema with sessions + documents(sessionId) + chatHistory(sessionId).
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(BRAND.dbNameMain, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        const sessions = db.createObjectStore('sessions', { keyPath: 'id' });
        const docs = db.createObjectStore('documents', { keyPath: 'id' });
        docs.createIndex('capturedAt', 'capturedAt');
        docs.createIndex('url', 'url');
        docs.createIndex('syncedToDrive', 'syncedToDrive');
        const history = db.createObjectStore('chatHistory', { keyPath: 'id' });
        history.createIndex('timestamp', 'timestamp');

        const now = '2026-01-01T00:00:00.000Z';
        sessions.put({ id: 'sess-1', title: 'Legacy Research', createdAt: now, updatedAt: now });
        sessions.put({ id: 'sess-empty', title: 'Empty Session', createdAt: now, updatedAt: now });
        docs.put({
          id: 'legacy-doc-1',
          sessionId: 'sess-1',
          title: 'Migrated Paper',
          url: 'https://legacy.test/paper',
          content: '# Paper\n\nLegacy body',
          capturedAt: now,
          wordCount: 3,
          syncedToDrive: false,
          enabled: true,
        });
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });

    // Opening through db.ts upgrades v2 -> v5.
    const migratedProject = await getProject('sess-1');
    expect(migratedProject?.documentIds).toEqual(['legacy-doc-1']);
    expect((await getProject('sess-empty'))?.documentIds).toEqual([]);

    const visibleDocs = await listDocuments('sess-1');
    expect(visibleDocs.map(d => d.id)).toEqual(['legacy-doc-1']);
    expect(visibleDocs[0].projectId).toBe('sess-1');

    // deleteOrphanDocuments must NOT delete migrated documents.
    expect(await deleteOrphanDocuments()).toBe(0);
    expect(await getDocument('legacy-doc-1')).toBeDefined();
  });

  it('v4-to-v5 migration backfills undefined Project.documentIds without re-linking unlinked docs on modern projects', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(BRAND.dbNameMain, 4);
      req.onupgradeneeded = () => {
        const db = req.result;
        const projects = db.createObjectStore('projects', { keyPath: 'id' });
        db.createObjectStore('chats', { keyPath: 'id' }).createIndex('projectId', 'projectId');
        const docs = db.createObjectStore('documents', { keyPath: 'id' });
        docs.createIndex('capturedAt', 'capturedAt');
        docs.createIndex('url', 'url');
        docs.createIndex('syncedToDrive', 'syncedToDrive');
        docs.createIndex('projectId', 'projectId');
        db.createObjectStore('chunks', { keyPath: 'id' });
        db.createObjectStore('settings', { keyPath: 'key' });
        db.createObjectStore('docImages', { keyPath: 'id' });
        db.createObjectStore('chatHistory', { keyPath: 'id' });

        const now = '2026-01-01T00:00:00.000Z';
        // Previously migrated v3/v4 project missing documentIds
        projects.put({ id: 'p-migrated', title: 'Old Migrated', createdAt: now, updatedAt: now });
        // Modern v4 project where user unlinked a doc (explicit empty array)
        projects.put({ id: 'p-modern', title: 'Modern', documentIds: [], createdAt: now, updatedAt: now });

        docs.put({
          id: 'doc-migrated',
          projectId: 'p-migrated',
          title: 'Doc A',
          url: 'https://v4.test/a',
          content: 'A',
          capturedAt: now,
          wordCount: 1,
          syncedToDrive: false,
          enabled: true,
        });
        docs.put({
          id: 'doc-stale',
          projectId: 'p-modern',
          title: 'Doc B',
          url: 'https://v4.test/b',
          content: 'B',
          capturedAt: now,
          wordCount: 1,
          syncedToDrive: false,
          enabled: true,
        });
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });

    expect((await getProject('p-migrated'))?.documentIds).toEqual(['doc-migrated']);
    expect((await listDocuments('p-migrated')).map(d => d.id)).toEqual(['doc-migrated']);
    // Modern project already had an explicit documentIds array — must stay untouched.
    expect((await getProject('p-modern'))?.documentIds).toEqual([]);
  });

  it('deduplicates concurrent openDB calls into a single indexedDB.open request (FILE-13-FILE-13-004)', async () => {
    const openSpy = vi.spyOn(indexedDB, 'open');
    const [db1, db2, db3] = await Promise.all([openDB(), openDB(), openDB()]);
    expect(db1).toBe(db2);
    expect(db2).toBe(db3);
    expect(openSpy).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();
  });

  it('prevents duplicate documents when saveDocument races concurrently on the same URL (FILE-14-FILE-14-03)', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>(r => { releaseFirst = r; });
    let markBothStarted!: () => void;
    const bothStarted = new Promise<void>(r => { markBothStarted = r; });
    let embedCalls = 0;
    sendToOffscreenMock.mockImplementation(async (msg: any) => {
      embedCalls++;
      if (embedCalls === 2) markBothStarted();
      if (embedCalls <= 2) await gate;
      return { ok: true, embeddings: (msg.texts as string[]).map(() => new Array(384).fill(0.4)) };
    });

    const p1 = saveDocument(makeDoc('https://race-dup.test/same', 'Dup A'), [makeChunk('body A', 0)]);
    const p2 = saveDocument(makeDoc('https://race-dup.test/same', 'Dup B'), [makeChunk('body B', 0)]);
    await bothStarted;
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    const dupFlags = [!!r1.isDuplicate, !!r2.isDuplicate].sort();
    expect(dupFlags).toEqual([false, true]);
    expect(r1.id).toBe(r2.id);

    const allDocs = await listDocuments();
    expect(allDocs.filter(d => d.url === 'https://race-dup.test/same').length).toBe(1);
    expect((await getAllChunks()).length).toBe(1);
  });

  it('linkDocumentToProject does not write dangling references when project or doc is missing (XC-03-XC-03-8)', async () => {
    const p1 = await createProject('Existing Project');
    const { id: d1 } = await saveDocument(makeDoc('https://dangling.test/1'), [makeChunk('body')]);

    // Missing project must not set doc.projectId.
    await linkDocumentToProject('nonexistent-project', d1);
    expect((await getDocument(d1))?.projectId).toBeUndefined();

    // Missing doc must not append to project.documentIds.
    await linkDocumentToProject(p1, 'nonexistent-doc');
    expect((await getProject(p1))?.documentIds).toEqual([]);
  });

  it('updateDocumentContent finalizes chunk anchors, resets syncedToDrive while keeping driveFileId, and clears pendingEmbed (FILE-14-FILE-14-04)', async () => {
    const { id } = await saveDocument(
      makeDoc('https://yt.test/watch?v=1', 'Raw Video'),
      [makeChunk('raw transcript', 0)],
      { deferEmbed: true }
    );
    await updateDocumentSync(id, true, 'drive-file-42');

    const updatedChunks = await updateDocumentContent(
      id,
      '# Synthesized\n\nDetailed notes.',
      [makeChunk('synthesized chunk', 0)]
    );

    const doc = await getDocument(id);
    expect(doc?.syncedToDrive).toBe(false);
    expect(doc?.driveFileId).toBe('drive-file-42');
    expect(doc?.pendingEmbed).toBeUndefined();
    expect(updatedChunks.length).toBe(1);
    expect(updatedChunks[0].anchorId.startsWith(`${makeDocShortId(id)}.`)).toBe(true);
  });

  it('rejects empty-array embeddings and preserves pendingEmbed on partial batch failures (FILE-14-FILE-14-02)', async () => {
    const { id } = await saveDocument(
      makeDoc('https://empty-vec.test/1'),
      [makeChunk('c1', 0), makeChunk('c2', 1)],
      { deferEmbed: true }
    );

    // Offscreen returning empty vectors [] must be treated as failure, keeping pendingEmbed.
    sendToOffscreenMock.mockResolvedValueOnce({ ok: true, embeddings: [[], []] });
    await expect(embedChunksForDoc(id)).rejects.toThrow(/Embedding failed/i);
    expect((await getDocument(id))?.pendingEmbed).toBe(true);

    // Partial result (1 valid vector + 1 empty) must persist valid vec but NOT clear pendingEmbed.
    sendToOffscreenMock.mockResolvedValueOnce({ ok: true, embeddings: [new Array(384).fill(0.5), []] });
    await embedChunksForDoc(id);
    expect((await getDocument(id))?.pendingEmbed).toBe(true);
  });

  it('streams sync stats, unsynced docs, chunk search, and bounded getChunksForDocs accurately', async () => {
    vi.stubGlobal('chrome', {
      storage: { local: { get: vi.fn(async () => ({ syncResearchSources: false })) } },
    });
    try {
      const { id: d1 } = await saveDocument(makeDoc('https://s.test/1', 'Synced'), [makeChunk('alpha needle', 0), makeChunk('alpha two', 1)]);
      const { id: d2 } = await saveDocument(makeDoc('https://s.test/2', 'Pending'), [makeChunk('beta three', 0), makeChunk('beta four', 1)]);
      await updateDocumentSync(d1, true, 'df-1');

      const stats = await getSyncStats();
      expect(stats).toEqual({ synced: 1, pending: 1, total: 2 });

      const unsynced = await getUnsyncedDocuments();
      expect(unsynced.map(d => d.id)).toEqual([d2]);

      const hits = await searchChunks('needle');
      expect(hits.map(c => c.docId)).toEqual([d1]);

      const bounded = await getChunksForDocs([d1, d2], 3);
      expect(bounded.length).toBe(3);

      const ids = await listDocumentIds();
      expect(new Set(ids)).toEqual(new Set([d1, d2]));

      const matched = await findDocumentIds((d) => d.title === 'Pending');
      expect(matched).toEqual([d2]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
