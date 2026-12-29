import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const saveDocumentMock = vi.fn();
const updateDocumentSyncMock = vi.fn();
const getUnsyncedDocumentsMock = vi.fn();
const listDocumentsMock = vi.fn();
const linkDocumentToProjectMock = vi.fn();
const getProjectMock = vi.fn();
const listProjectsMock = vi.fn();
const createProjectMock = vi.fn();
const getKnownDriveFileIdsMock = vi.fn();
const resetSyncStatusMock = vi.fn();
const getSyncStatsMock = vi.fn();
const addChunksToVectorStoreMock = vi.fn();

vi.mock('../../lib/db', () => ({
  saveDocument: (...a: unknown[]) => saveDocumentMock(...a),
  updateDocumentSync: (...a: unknown[]) => updateDocumentSyncMock(...a),
  getUnsyncedDocuments: (...a: unknown[]) => getUnsyncedDocumentsMock(...a),
  listDocuments: (...a: unknown[]) => listDocumentsMock(...a),
  linkDocumentToProject: (...a: unknown[]) => linkDocumentToProjectMock(...a),
  getProject: (...a: unknown[]) => getProjectMock(...a),
  listProjects: (...a: unknown[]) => listProjectsMock(...a),
  createProject: (...a: unknown[]) => createProjectMock(...a),
  getKnownDriveFileIds: (...a: unknown[]) => getKnownDriveFileIdsMock(...a),
  resetSyncStatus: (...a: unknown[]) => resetSyncStatusMock(...a),
  getSyncStats: (...a: unknown[]) => getSyncStatsMock(...a),
}));

vi.mock('../../lib/vector-store', () => ({
  addChunksToVectorStore: (...a: unknown[]) => addChunksToVectorStoreMock(...a),
}));

import {
  escapeDriveQueryLiteral,
  isVisibleDriveFolder,
  buildDriveFolderSearchQuery,
  createDriveOperationQueue,
} from '../sw/drive-sync-helpers';
import {
  handleSyncToDrive,
  handleListDriveFiles,
  handleImportFromDrive,
  handleReconcileFromDrive,
} from '../sw/drive-sync';
import { PROJECT_FOLDERS } from '../../lib/vault-layout';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 401 ? 'Unauthorized' : 'Error',
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function installChromeMocks(initialStorage: Record<string, unknown> = {}, tokens = ['tok-1']) {
  const store: Record<string, unknown> = { ...initialStorage };
  let tokenIdx = 0;
  const removeCachedAuthToken = vi.fn((_opts: { token: string }, cb: () => void) => cb());
  const getAuthToken = vi.fn((_opts: { interactive: boolean }, cb: (tok?: string) => void) => {
    const tok = tokens[Math.min(tokenIdx++, tokens.length - 1)];
    cb(tok);
  });

  (globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async (keys: string[] | string) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in store) out[k] = store[k];
          return out;
        }),
        set: vi.fn(async (patch: Record<string, unknown>) => {
          Object.assign(store, patch);
        }),
      },
    },
    identity: { getAuthToken, removeCachedAuthToken },
    runtime: { sendMessage: vi.fn(async () => ({})), lastError: undefined },
  };
  return { store, getAuthToken, removeCachedAuthToken };
}

describe('drive-sync-helpers', () => {
  it('FILE-03-03: escapes single quotes and backslashes for Drive q literals', () => {
    expect(escapeDriveQueryLiteral("Alice's Notes")).toBe("Alice\\'s Notes");
    expect(escapeDriveQueryLiteral('A\\B\'C')).toBe("A\\\\B\\'C");
    expect(buildDriveFolderSearchQuery("Alice's Notes", 'root-id')).toBe(
      "name='Alice\\'s Notes' and mimeType='application/vnd.google-apps.folder' and 'root-id' in parents and trashed=false"
    );
  });

  it('includes all vault PROJECT_FOLDERS and skips dot-folders like .obsidian', () => {
    for (const folder of PROJECT_FOLDERS) {
      expect(isVisibleDriveFolder({ name: folder })).toBe(true);
    }
    expect(isVisibleDriveFolder({ name: '.obsidian' })).toBe(false);
    expect(isVisibleDriveFolder({ name: '.trash' })).toBe(false);
    expect(isVisibleDriveFolder({ name: '.git' })).toBe(false);
    expect(isVisibleDriveFolder({ name: '' })).toBe(false);
  });

  it('coalesces overlapping sync calls and never runs two sync passes concurrently', async () => {
    const queue = createDriveOperationQueue();
    let active = 0;
    let maxConcurrent = 0;
    let calls = 0;

    const runner = async () => {
      calls++;
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { pass: calls };
    };

    const [r1, r2, r3] = await Promise.all([
      queue.enqueueSync({ interactive: false, allowCreateDuplicate: false }, runner),
      queue.enqueueSync({ interactive: false, allowCreateDuplicate: false }, runner),
      queue.enqueueSync({ interactive: true, allowCreateDuplicate: false }, runner),
    ]);

    expect(maxConcurrent).toBe(1);
    expect(calls).toBe(2); // initial pass + single coalesced follow-up pass
    expect(r1).toEqual({ pass: 1 });
    expect(r2).toEqual({ pass: 2 });
    expect(r3).toEqual({ pass: 2 });
  });
});

describe('drive-sync handlers regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getKnownDriveFileIdsMock.mockResolvedValue(new Set());
    listProjectsMock.mockResolvedValue([]);
    getUnsyncedDocumentsMock.mockResolvedValue([]);
    listDocumentsMock.mockResolvedValue([]);
    updateDocumentSyncMock.mockResolvedValue(undefined);
    linkDocumentToProjectMock.mockResolvedValue(undefined);
    addChunksToVectorStoreMock.mockResolvedValue(undefined);
    saveDocumentMock.mockImplementation(async (_doc: any, chunks: any[]) => ({
      id: `doc-${Math.random().toString(36).slice(2, 7)}`,
      chunks,
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('XC-08-01 / FILE-03-01 / XC-19-02: list and import recurse into vault subfolders, skip .obsidian, and handle Default Session & missing subfolders', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getProjectMock.mockImplementation(async (pid: string) => {
      if (pid === 'proj-default') return { id: 'proj-default', title: 'Default Session' };
      if (pid === 'proj-missing') return { id: 'proj-missing', title: 'Unsynced Workspace' };
      return null;
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (url.includes('Default%20Session')) {
        return jsonResponse({ files: [{ id: 'sub-default' }] });
      }
      if (url.includes('Unsynced%20Workspace')) {
        return jsonResponse({ files: [] });
      }
      if (url.includes("'sub-default'%20in%20parents") || decodeURIComponent(url).includes("'sub-default' in parents")) {
        return jsonResponse({
          files: [
            { id: 'f-captures', name: 'captures', mimeType: 'application/vnd.google-apps.folder', createdTime: '2026-01-01' },
            { id: 'f-research', name: 'research', mimeType: 'application/vnd.google-apps.folder', createdTime: '2026-01-01' },
            { id: 'f-dot', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', createdTime: '2026-01-01' },
          ],
        });
      }
      if (decodeURIComponent(url).includes("'f-captures' in parents")) {
        if (url.includes('pageToken=p2')) {
          return jsonResponse({
            files: [{ id: 'md-2', name: 'second.md', mimeType: 'text/markdown', createdTime: '2026-01-02' }],
          });
        }
        return jsonResponse({
          nextPageToken: 'p2',
          files: [{ id: 'md-1', name: 'first.md', mimeType: 'text/markdown', createdTime: '2026-01-01' }],
        });
      }
      if (decodeURIComponent(url).includes("'f-research' in parents")) {
        return jsonResponse({
          files: [{ id: 'md-3', name: 'report.md', mimeType: 'text/markdown', createdTime: '2026-01-03' }],
        });
      }
      if (decodeURIComponent(url).includes("'f-dot' in parents")) {
        throw new Error('must never descend into .obsidian');
      }
      if (url.includes('alt=media')) {
        return jsonResponse('# Imported Doc\n\nBody text');
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const listed = await handleListDriveFiles({ projectId: 'proj-default' });
    const ids = (listed.files as Array<{ id: string }>).map((f) => f.id).sort();
    expect(ids).toEqual(['md-1', 'md-2', 'md-3']);

    // Missing project subfolder must return [] instead of falling back to rootId.
    const missing = await handleListDriveFiles({ projectId: 'proj-missing' });
    expect(missing.files).toEqual([]);

    const imported = await handleImportFromDrive({ projectId: 'proj-default' });
    expect(imported).toEqual({ imported: 3, total: 3, skipped: 0, errors: [] });

    // Missing project subfolder in import also returns empty without scanning root.
    const missingImport = await handleImportFromDrive({ projectId: 'proj-missing' });
    expect(missingImport).toEqual({ imported: 0, total: 0, skipped: 0, errors: [] });
  });

  it('FILE-03-02 / XC-08-01: reconcile paginates root subfolders, skips .obsidian, recurses vault subfolders, and restores root-level .md files', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    createProjectMock.mockImplementation(async (title: string) => `created-${title}`);

    const fetchMock = vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      // Root subfolders paginated across two pages, including .obsidian
      if (decoded.includes("'root-1' in parents and mimeType='application/vnd.google-apps.folder'")) {
        if (url.includes('pageToken=sub-p2')) {
          return jsonResponse({ files: [{ id: 'proj-b', name: 'Beta' }] });
        }
        return jsonResponse({
          nextPageToken: 'sub-p2',
          files: [
            { id: 'dot-obs', name: '.obsidian' },
            { id: 'proj-a', name: 'Alpha' },
          ],
        });
      }
      // Root-level direct .md files
      if (decoded.includes("'root-1' in parents and mimeType!='application/vnd.google-apps.folder'")) {
        return jsonResponse({
          files: [{ id: 'root-md', name: 'loose-note.md', createdTime: '2026-01-01' }],
        });
      }
      if (decoded.includes("'proj-a' in parents")) {
        return jsonResponse({
          files: [{ id: 'a-cap', name: 'captures', mimeType: 'application/vnd.google-apps.folder', createdTime: '2026-01-01' }],
        });
      }
      if (decoded.includes("'a-cap' in parents")) {
        return jsonResponse({
          files: [{ id: 'md-a1', name: 'capture.md', mimeType: 'text/markdown', createdTime: '2026-01-01' }],
        });
      }
      if (decoded.includes("'proj-b' in parents")) {
        return jsonResponse({
          files: [{ id: 'b-spec', name: 'specs', mimeType: 'application/vnd.google-apps.folder', createdTime: '2026-01-01' }],
        });
      }
      if (decoded.includes("'b-spec' in parents")) {
        return jsonResponse({
          files: [{ id: 'md-b1', name: 'spec.md', mimeType: 'text/markdown', createdTime: '2026-01-01' }],
        });
      }
      if (url.includes('alt=media')) {
        return jsonResponse('# Restored\n\nContent');
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleReconcileFromDrive({ interactive: false });

    expect(createProjectMock).toHaveBeenCalledWith('Alpha');
    expect(createProjectMock).toHaveBeenCalledWith('Beta');
    expect(createProjectMock).not.toHaveBeenCalledWith('.obsidian');
    expect(res).toEqual({ imported: 3, projectsCreated: 2, folders: 2, errors: [] });
  });

  it('FILE-03-03: escapes apostrophes in Drive folder and project queries', async () => {
    installChromeMocks({ driveFolderName: "Alice's Vault" });
    const capturedQueries: string[] = [];

    const fetchMock = vi.fn(async (url: string) => {
      capturedQueries.push(decodeURIComponent(url));
      if (url.includes('files?q=')) {
        return jsonResponse({ files: [{ id: 'alice-root' }] });
      }
      return jsonResponse({ files: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    await handleSyncToDrive();

    expect(capturedQueries.some((q) => q.includes("name='Alice\\'s Vault'"))).toBe(true);
  });

  it('XC-08-02: invalidates cached OAuth token on HTTP 401, refreshes once, and retries', async () => {
    const { removeCachedAuthToken, getAuthToken } = installChromeMocks(
      { driveFolderName: 'Magpie', driveFolderId: 'root-1' },
      ['expired-tok', 'fresh-tok']
    );

    let call = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      call++;
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (call === 1) {
        expect(auth).toBe('Bearer expired-tok');
        return jsonResponse('Invalid Credentials', 401);
      }
      expect(auth).toBe('Bearer fresh-tok');
      return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleSyncToDrive();
    expect(res).toEqual({ synced: 0, total: 0, errors: [] });
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token: 'expired-tok' }, expect.any(Function));
    expect(getAuthToken).toHaveBeenCalledTimes(2);
  });

  it('XC-08-02: clears the refreshed token too when retry still returns HTTP 401', async () => {
    const { removeCachedAuthToken } = installChromeMocks(
      { driveFolderName: 'Magpie', driveFolderId: 'root-1' },
      ['revoked-1', 'revoked-2']
    );

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse('Revoked', 401)));

    await expect(handleSyncToDrive()).rejects.toThrow(/Drive API 401/);
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token: 'revoked-1' }, expect.any(Function));
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token: 'revoked-2' }, expect.any(Function));
  });

  it('XC-08-03: rejects cached driveFolderId when Sync Folder Name changed and enforces wrong-folder guard', async () => {
    installChromeMocks({ driveFolderName: 'RenamedVault', driveFolderId: 'old-root' });
    getKnownDriveFileIdsMock.mockResolvedValue(new Set(['existing-drive-file-1']));

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/files/old-root?fields=id,name,trashed')) {
        return jsonResponse({ id: 'old-root', name: 'Magpie', trashed: false });
      }
      if (url.includes('files?q=')) {
        return jsonResponse({ files: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(handleSyncToDrive()).rejects.toThrow(/RenamedVault.*already reference Drive files/i);
  });

  it('XC-08-04 / FILE-03-04: serializes overlapping handleSyncToDrive calls so the same doc is never uploaded twice', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    let syncedFlag = false;
    getUnsyncedDocumentsMock.mockImplementation(async () => (
      syncedFlag
        ? []
        : [{ id: 'doc-1', title: 'Race Doc', content: '# Race Doc', projectId: null }]
    ));
    updateDocumentSyncMock.mockImplementation(async () => {
      syncedFlag = true;
    });

    let uploadCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (url.includes('/upload/drive/v3/files')) {
        uploadCount++;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({ id: `uploaded-${uploadCount}` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const [res1, res2] = await Promise.all([handleSyncToDrive(), handleSyncToDrive()]);

    expect(uploadCount).toBe(1);
    expect(res1).toEqual({ synced: 1, total: 1, errors: [] });
    expect(res2).toEqual({ synced: 0, total: 0, errors: [] });
  });

  it('XC-17-009: falls back from PATCH to POST when existing driveFileId upload fails', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getUnsyncedDocumentsMock.mockResolvedValue([
      { id: 'doc-stale', title: 'Stale File', content: '# Body', driveFileId: 'deleted-id' },
    ]);

    const methods: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (url.includes('/upload/drive/v3/files/deleted-id')) {
        methods.push(init?.method || '');
        return jsonResponse('Not Found', 404);
      }
      if (url.includes('/upload/drive/v3/files?uploadType=multipart')) {
        methods.push(init?.method || '');
        return jsonResponse({ id: 'fresh-file-id' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleSyncToDrive();
    expect(methods).toEqual(['PATCH', 'POST']);
    expect(res).toEqual({ synced: 1, total: 1, errors: [] });
    expect(updateDocumentSyncMock).toHaveBeenCalledWith('doc-stale', true, 'fresh-file-id');
  });
});
