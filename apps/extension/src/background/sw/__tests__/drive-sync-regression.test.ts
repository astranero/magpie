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

vi.mock('../../../lib/db', () => ({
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

vi.mock('../../../lib/vector-store', () => ({
  addChunksToVectorStore: (...a: unknown[]) => addChunksToVectorStoreMock(...a),
}));

import {
  sanitizeSegment,
  resolveUniqueMarkdownFileName,
  createMultipartBoundary,
  extractFrontmatterSourceUrl,
} from '../drive-sync-helpers';
import {
  handleSyncToDrive,
  handleListDriveFiles,
  handleImportFromDrive,
  handleReconcileFromDrive,
} from '../drive-sync';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 401 ? 'Unauthorized' : 'Error',
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function installChromeMocks(initialStorage: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initialStorage };
  const removeCachedAuthToken = vi.fn((_opts: { token: string }, cb: () => void) => cb());
  const getAuthToken = vi.fn((_opts: { interactive: boolean }, cb: (tok?: string) => void) => cb('tok-1'));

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
}

describe('drive-sync Wave C2 helpers & safety regressions', () => {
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

  it('FILE-03-07 / XC-08-06: sanitizeSegment strips whitespace/dots safely and resolveUniqueMarkdownFileName avoids collisions', () => {
    expect(sanitizeSegment(' .name ')).toBe('name');
    expect(sanitizeSegment('   ...   ')).toBe('untitled');
    expect(sanitizeSegment('')).toBe('untitled');
    expect(sanitizeSegment(undefined)).toBe('untitled');
    expect(sanitizeSegment(null)).toBe('untitled');
    expect(sanitizeSegment(`${'a'.repeat(119)}.extra`)).toBe('a'.repeat(119));

    const used = new Map<string, string>();
    const first = resolveUniqueMarkdownFileName('Meeting Notes', 'doc-1', used);
    const second = resolveUniqueMarkdownFileName('Meeting Notes', 'doc-2', used);
    const third = resolveUniqueMarkdownFileName('meeting notes', 'doc-3', used);
    const repeatFirst = resolveUniqueMarkdownFileName('Meeting Notes', 'doc-1', used);

    expect(first).toBe('Meeting Notes.md');
    expect(repeatFirst).toBe('Meeting Notes.md');
    expect(second).toMatch(/^Meeting Notes-[0-9a-f]{8}\.md$/);
    expect(third).toMatch(/^meeting notes-[0-9a-f]{8}\.md$/);
    expect(new Set([first.toLowerCase(), second.toLowerCase(), third.toLowerCase()]).size).toBe(3);
  });

  it('FILE-03-06: createMultipartBoundary avoids static boundary and content collisions', () => {
    const b1 = createMultipartBoundary('hello ----MAGPIE_BOUNDARY world');
    const b2 = createMultipartBoundary('hello ----MAGPIE_BOUNDARY world');
    expect(b1).not.toBe('----MAGPIE_BOUNDARY');
    expect(b1).not.toBe(b2);
    expect('hello ----MAGPIE_BOUNDARY world'.includes(b1)).toBe(false);
  });

  it('XC-08-11: extractFrontmatterSourceUrl extracts valid http(s) URLs and ignores non-http values', () => {
    expect(extractFrontmatterSourceUrl('---\ntitle: "A"\nsource: "https://example.com/a?x=1"\n---\nBody')).toBe(
      'https://example.com/a?x=1'
    );
    expect(extractFrontmatterSourceUrl("---\nsource: 'http://example.org/p'\n---\nBody")).toBe(
      'http://example.org/p'
    );
    expect(extractFrontmatterSourceUrl('---\nsource: https://docs.example.com/guide\n---\nBody')).toBe(
      'https://docs.example.com/guide'
    );
    expect(extractFrontmatterSourceUrl('---\nsource: "javascript:alert(1)"\n---\nBody')).toBe('');
    expect(extractFrontmatterSourceUrl('---\nsource: "local-file.pdf"\n---\nBody')).toBe('');
    expect(extractFrontmatterSourceUrl('# No frontmatter')).toBe('');
  });

  it('XC-08-05 / FILE-03-05: does not fall back from PATCH to POST on transient 429/5xx/timeout errors', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getUnsyncedDocumentsMock.mockResolvedValue([
      { id: 'doc-429', title: 'Rate Limited', content: '# A', driveFileId: 'drv-429' },
      { id: 'doc-503', title: 'Server Down', content: '# B', driveFileId: 'drv-503' },
      { id: 'doc-timeout', title: 'Timed Out', content: '# C', driveFileId: 'drv-timeout' },
    ]);

    const calls: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      calls.push({ method, url });
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (url.includes('/upload/drive/v3/files/drv-429')) return jsonResponse('Rate limit', 429);
      if (url.includes('/upload/drive/v3/files/drv-503')) return jsonResponse('Unavailable', 503);
      if (url.includes('/upload/drive/v3/files/drv-timeout')) {
        const timeoutErr = new Error('Timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw new Error(`Unexpected fallback POST or fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleSyncToDrive();
    expect(res.synced).toBe(0);
    expect(res.total).toBe(3);
    expect((res.errors as string[]).length).toBe(3);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(updateDocumentSyncMock).not.toHaveBeenCalled();
  });

  it('XC-08-05: moves existing Drive file parents via addParents/removeParents when PATCH parent differs', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    listProjectsMock.mockResolvedValue([{ id: 'proj-1', title: 'Research' }]);
    getUnsyncedDocumentsMock.mockResolvedValue([
      {
        id: 'doc-moved',
        title: 'Moved Note',
        url: 'https://example.com/article',
        content: '# Body',
        projectId: 'proj-1',
        driveFileId: 'drv-moved',
      },
    ]);

    const patchUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (decoded.includes("name='Research'")) return jsonResponse({ files: [{ id: 'sub-research' }] });
      if (decoded.includes("name='captures'")) return jsonResponse({ files: [{ id: 'leaf-captures' }] });
      if (url.includes('/upload/drive/v3/files/drv-moved')) {
        patchUrls.push(url);
        return jsonResponse({ id: 'drv-moved', parents: ['old-folder-id'] });
      }
      if (url.includes('/drive/v3/files/drv-moved?')) {
        patchUrls.push(url);
        expect(init?.method).toBe('PATCH');
        return jsonResponse({ id: 'drv-moved' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleSyncToDrive();
    expect(res).toEqual({ synced: 1, total: 1, errors: [] });
    expect(patchUrls).toHaveLength(2);
    expect(patchUrls[1]).toContain('addParents=leaf-captures');
    expect(patchUrls[1]).toContain('removeParents=old-folder-id');
  });

  it('XC-08-06 / FILE-03-07 / FILE-03-06: disambiguates duplicate/prefix/dotfile titles and uses dynamic multipart boundary', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    const longPrefix = 'A'.repeat(125);
    const syncedExisting = {
      id: 'doc-existing',
      title: 'Shared Title',
      content: '# Existing',
      syncedToDrive: true,
      driveFileId: 'drv-existing',
      capturedAt: '2026-01-01T00:00:00Z',
    };
    const unsyncedDocs = [
      { id: 'doc-dup', title: 'Shared Title', content: '# Contains ----MAGPIE_BOUNDARY marker', capturedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-dot', title: '  ...  ', content: '# Dot title', capturedAt: '2026-01-03T00:00:00Z' },
      { id: 'doc-missing-title', title: undefined, content: '# Missing title', capturedAt: '2026-01-04T00:00:00Z' },
      { id: 'doc-long-1', title: `${longPrefix}-one`, content: '# L1', capturedAt: '2026-01-05T00:00:00Z' },
      { id: 'doc-long-2', title: `${longPrefix}-two`, content: '# L2', capturedAt: '2026-01-06T00:00:00Z' },
    ];
    listDocumentsMock.mockResolvedValue([syncedExisting, ...unsyncedDocs]);
    getUnsyncedDocumentsMock.mockResolvedValue(unsyncedDocs);

    const uploadedNames: string[] = [];
    const seenBoundaries: string[] = [];
    let counter = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (url.includes('/upload/drive/v3/files?uploadType=multipart')) {
        const ct = String((init?.headers as Record<string, string>)?.['Content-Type'] || '');
        const bMatch = /boundary=([^\s;]+)/.exec(ct);
        expect(bMatch).not.toBeNull();
        const boundary = bMatch![1];
        expect(boundary).not.toBe('----MAGPIE_BOUNDARY');
        seenBoundaries.push(boundary);

        const body = String(init?.body || '');
        const parts = body.split(`--${boundary}`);
        const metaJson = parts[1]?.split('\r\n\r\n')[1]?.trim() || '{}';
        const meta = JSON.parse(metaJson);
        uploadedNames.push(meta.name);
        return jsonResponse({ id: `up-${++counter}` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleSyncToDrive();
    expect(res).toEqual({ synced: 5, total: 5, errors: [] });
    expect(uploadedNames.every((n) => !n.startsWith('.') && n.endsWith('.md'))).toBe(true);
    expect(uploadedNames[0]).toMatch(/^Shared Title-[0-9a-f]{8}\.md$/);
    expect(uploadedNames[1]).toBe('untitled.md');
    expect(uploadedNames[2]).toMatch(/^untitled-[0-9a-f]{8}\.md$/);
    expect(new Set(uploadedNames.map((n) => n.toLowerCase())).size).toBe(5);
    expect(new Set(seenBoundaries).size).toBe(5);
  });

  it('XC-08-11: import preserves frontmatter source URL and handles duplicate URL gracefully', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getProjectMock.mockResolvedValue({ id: 'proj-1', title: 'Alpha' });

    const mdWithUrl = '---\ntitle: "Guide"\nsource: "https://example.com/guide"\ntype: web-capture\n---\n\n# Guide\n\nBody text here.';
    const mdDupUrl = '---\ntitle: "Existing"\nsource: "https://example.com/existing"\n---\n\n# Existing\n\nDuplicate body.';

    saveDocumentMock.mockImplementation(async (doc: any, chunks: any[]) => {
      if (doc.url === 'https://example.com/existing') {
        return { id: 'existing-doc-id', chunks: [], isDuplicate: true, existingId: 'existing-doc-id' };
      }
      return { id: 'new-doc-id', chunks };
    });

    const fetchMock = vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (decoded.includes("name='Alpha'")) return jsonResponse({ files: [{ id: 'sub-alpha' }] });
      if (decoded.includes("'sub-alpha' in parents")) {
        return jsonResponse({
          files: [
            { id: 'f-new', name: 'guide.md', mimeType: 'text/markdown', createdTime: '2026-01-01' },
            { id: 'f-dup', name: 'existing.md', mimeType: 'text/markdown', createdTime: '2026-01-02' },
          ],
        });
      }
      if (url.includes('/files/f-new?alt=media')) return jsonResponse(mdWithUrl);
      if (url.includes('/files/f-dup?alt=media')) return jsonResponse(mdDupUrl);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleImportFromDrive({ projectId: 'proj-1' });
    expect(res).toEqual({ imported: 1, total: 2, skipped: 1, errors: [] });
    expect(saveDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.com/guide', driveFileId: 'f-new' }),
      expect.any(Array)
    );
    expect(saveDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.com/existing', driveFileId: 'f-dup' }),
      expect.any(Array)
    );
    expect(linkDocumentToProjectMock).toHaveBeenCalledWith('proj-1', 'existing-doc-id');
    expect(addChunksToVectorStoreMock).toHaveBeenCalledTimes(1);
  });

  it('FILE-03-08: handleImportFromDrive collects per-file errors instead of silently swallowing failures', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getProjectMock.mockResolvedValue({ id: 'proj-1', title: 'Alpha' });

    const fetchMock = vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (decoded.includes("name='Alpha'")) return jsonResponse({ files: [{ id: 'sub-alpha' }] });
      if (decoded.includes("'sub-alpha' in parents")) {
        return jsonResponse({
          files: [
            { id: 'f-ok', name: 'good.md', mimeType: 'text/markdown', createdTime: '2026-01-01' },
            { id: 'f-bad', name: 'broken.md', mimeType: 'text/markdown', createdTime: '2026-01-02' },
          ],
        });
      }
      if (url.includes('/files/f-ok?alt=media')) return jsonResponse('# Good');
      if (url.includes('/files/f-bad?alt=media')) return jsonResponse('Internal Server Error', 500);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleImportFromDrive({ projectId: 'proj-1' });
    expect(res.imported).toBe(1);
    expect(res.total).toBe(2);
    expect(res.skipped).toBe(0);
    expect(res.errors).toEqual([expect.stringMatching(/^broken\.md: Drive API 500/)]);
  });

  it('XC-08-XC-08-08: handleImportFromDrive and handleReconcileFromDrive return all per-file errors on total failure without reporting in-sync progress', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    getProjectMock.mockResolvedValue({ id: 'proj-1', title: 'Alpha' });

    const fetchMock = vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (decoded.includes("name='Alpha'")) return jsonResponse({ files: [{ id: 'sub-alpha' }] });
      if (decoded.includes("'root-1' in parents and mimeType='application/vnd.google-apps.folder'")) {
        return jsonResponse({ files: [{ id: 'sub-alpha', name: 'Alpha' }] });
      }
      if (decoded.includes("'root-1' in parents and mimeType!='application/vnd.google-apps.folder'")) {
        return jsonResponse({ files: [] });
      }
      if (decoded.includes("'sub-alpha' in parents")) {
        return jsonResponse({
          files: [
            { id: 'f-1', name: 'fail1.md', mimeType: 'text/markdown', createdTime: '2026-01-01' },
            { id: 'f-2', name: 'fail2.md', mimeType: 'text/markdown', createdTime: '2026-01-02' },
          ],
        });
      }
      if (url.includes('alt=media')) return jsonResponse('Forbidden', 403);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const importRes = await handleImportFromDrive({ projectId: 'proj-1', fileIds: ['f-1', 'f-2'] });
    expect(importRes).toEqual({
      imported: 0,
      total: 2,
      skipped: 0,
      errors: [
        expect.stringMatching(/^fail1\.md: Drive API 403/),
        expect.stringMatching(/^fail2\.md: Drive API 403/),
      ],
    });

    const sendMessageMock = (globalThis as any).chrome.runtime.sendMessage as ReturnType<typeof vi.fn>;
    sendMessageMock.mockClear();
    const reconcileRes = await handleReconcileFromDrive({ interactive: false });
    expect(reconcileRes.imported).toBe(0);
    expect(reconcileRes.errors).toEqual([
      expect.stringMatching(/^fail1\.md: Drive API 403/),
      expect.stringMatching(/^fail2\.md: Drive API 403/),
    ]);
    const progressTexts = sendMessageMock.mock.calls.map((c) => c[0]?.text);
    expect(progressTexts).not.toContain('Everything already in sync.');
    expect(progressTexts.some((t) => typeof t === 'string' && /failed/i.test(t))).toBe(true);
  });

  it('XC-08-12: list, import, and reconcile never create an empty Drive folder when folder is missing after reinstall', async () => {
    installChromeMocks({ driveFolderName: 'Magpie' });
    getKnownDriveFileIdsMock.mockResolvedValue(new Set());

    const postCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postCalls.push(url);
        throw new Error('Read-only Drive flow must never POST/create a folder');
      }
      if (url.includes('files?q=')) return jsonResponse({ files: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(handleListDriveFiles()).rejects.toThrow(/Drive folder "Magpie" was not found/i);
    await expect(handleImportFromDrive({ projectId: 'proj-1' })).rejects.toThrow(
      /Drive folder "Magpie" was not found/i
    );
    await expect(handleReconcileFromDrive({ interactive: false })).rejects.toThrow(
      /Drive folder "Magpie" was not found/i
    );
    expect(postCalls).toEqual([]);
  });

  it('C3-V2: handleReconcileFromDrive matches existing local projects by sanitized folder name without creating duplicates', async () => {
    installChromeMocks({ driveFolderName: 'Magpie', driveFolderId: 'root-1' });
    listProjectsMock.mockResolvedValue([
      { id: 'proj-sanitized', title: 'Q1: Research / Notes' },
    ]);

    const fetchMock = vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (url.includes('/files/root-1?fields=id,name,trashed')) {
        return jsonResponse({ id: 'root-1', name: 'Magpie', trashed: false });
      }
      if (decoded.includes("'root-1' in parents and mimeType='application/vnd.google-apps.folder'")) {
        return jsonResponse({
          files: [{ id: 'sub-q1', name: sanitizeSegment('Q1: Research / Notes') }],
        });
      }
      if (decoded.includes("'root-1' in parents and mimeType!='application/vnd.google-apps.folder'")) {
        return jsonResponse({ files: [] });
      }
      if (decoded.includes("'sub-q1' in parents")) {
        return jsonResponse({
          files: [{ id: 'f-q1', name: 'summary.md', mimeType: 'text/markdown', createdTime: '2026-01-01' }],
        });
      }
      if (url.includes('/files/f-q1?alt=media')) return jsonResponse('# Q1 Summary');
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleReconcileFromDrive({ interactive: false });
    expect(res.imported).toBe(1);
    expect(res.projectsCreated).toBe(0);
    expect(createProjectMock).not.toHaveBeenCalled();
    expect(linkDocumentToProjectMock).toHaveBeenCalledWith('proj-sanitized', expect.any(String));
  });
});
