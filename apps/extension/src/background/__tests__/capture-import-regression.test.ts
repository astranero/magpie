import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveDocumentMock = vi.fn();
const getDocumentMock = vi.fn();
const linkDocumentToProjectMock = vi.fn();
const saveDocImagesMock = vi.fn();
const embedChunksForDocMock = vi.fn();
const addChunksToVectorStoreMock = vi.fn();
const invalidateDocInVectorStoreMock = vi.fn();
const resetSessionIndexMock = vi.fn();
const resetLibraryIndexMock = vi.fn();
const scrapeTabViaContentScriptMock = vi.fn();
const synthesizeYouTubeCaptureMock = vi.fn();
const handleSyncToDriveMock = vi.fn();
const resolveLinkTargetMock = vi.fn();
const dataUrlToBlobMock = vi.fn();

vi.mock('../../lib/db', () => ({
  saveDocument: (...a: unknown[]) => saveDocumentMock(...a),
  getDocument: (...a: unknown[]) => getDocumentMock(...a),
  linkDocumentToProject: (...a: unknown[]) => linkDocumentToProjectMock(...a),
  saveDocImages: (...a: unknown[]) => saveDocImagesMock(...a),
  embedChunksForDoc: (...a: unknown[]) => embedChunksForDocMock(...a),
}));

vi.mock('../../lib/vector-store', () => ({
  addChunksToVectorStore: (...a: unknown[]) => addChunksToVectorStoreMock(...a),
  invalidateDocInVectorStore: (...a: unknown[]) => invalidateDocInVectorStoreMock(...a),
  resetSessionIndex: (...a: unknown[]) => resetSessionIndexMock(...a),
  resetLibraryIndex: (...a: unknown[]) => resetLibraryIndexMock(...a),
}));

vi.mock('../../lib/pdf-parser', () => ({
  pdfUrlToBody: vi.fn(),
  pdfOpfsToBody: vi.fn(),
  pdfBase64ToBody: vi.fn(),
  ensureOffscreen: vi.fn(),
}));

vi.mock('../deep-researcher', () => ({
  scrapeUrl: vi.fn(),
}));

vi.mock('../sw/state', () => ({
  notifyImportProgress: vi.fn(),
  notifySidepanelSync: vi.fn(),
  flashBadge: vi.fn(),
}));

vi.mock('../sw/media-utils', () => ({
  dataUrlToBlob: (...a: unknown[]) => dataUrlToBlobMock(...a),
  fetchViaJina: vi.fn(),
  imageToText: vi.fn(),
  resolveLinkTarget: (...a: unknown[]) => resolveLinkTargetMock(...a),
  urlIsPdf: vi.fn(async () => false),
}));

vi.mock('../sw/page-context', () => ({
  scrapeTabViaContentScript: (...a: unknown[]) => scrapeTabViaContentScriptMock(...a),
}));

vi.mock('../sw/drive-sync', () => ({
  handleSyncToDrive: (...a: unknown[]) => handleSyncToDriveMock(...a),
}));

vi.mock('../sw/youtube-synthesis', () => ({
  synthesizeYouTubeCapture: (...a: unknown[]) => synthesizeYouTubeCaptureMock(...a),
}));

import {
  handleImportLocalMd,
  captureTab,
  captureSelectionFromContextMenu,
} from '../sw/capture-import';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

describe('capture-import regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handleSyncToDriveMock.mockResolvedValue({ synced: 0, total: 0, errors: [] });
    resolveLinkTargetMock.mockResolvedValue('proj-1');
    dataUrlToBlobMock.mockResolvedValue(new Blob(['img'], { type: 'image/png' }));
    saveDocImagesMock.mockResolvedValue(undefined);
    linkDocumentToProjectMock.mockResolvedValue(undefined);
    addChunksToVectorStoreMock.mockResolvedValue(undefined);
    embedChunksForDocMock.mockResolvedValue([{ id: 'c1', docId: 'doc-1', anchorId: 'd1.s0.p0', text: 'x' }]);
    saveDocumentMock.mockImplementation(async (doc: any, chunks: any[]) => ({
      id: 'doc-1',
      chunks: chunks.map((c, i) => ({ ...c, id: `c${i}`, docId: 'doc-1' })),
      doc,
    }));
  });

  it('FILE-05-01: preserves stripped magpie-img:// links when local markdown already has frontmatter', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const mdWithFm = `---\ntitle: Existing Note\ntype: web-capture\n---\n\n# Diagram\n\n![arch](${dataUrl})\n\nBody text.`;

    const res = await handleImportLocalMd({
      projectId: 'proj-1',
      files: [{ name: 'existing.md', content: mdWithFm }],
    });

    expect(res).toEqual({ imported: 1, total: 1, errors: [] });
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    const savedDoc = saveDocumentMock.mock.calls[0][0];
    expect(savedDoc.content).toContain('title: Existing Note');
    expect(savedDoc.content).toContain('![arch](magpie-img://md.1)');
    expect(savedDoc.content).not.toContain('data:image/png;base64,');
    expect(saveDocImagesMock).toHaveBeenCalledTimes(1);
    expect(saveDocImagesMock.mock.calls[0][1][0].imgId).toBe('md.1');
  });

  it('FILE-05-01: prepends frontmatter and strips data URIs when local markdown has no frontmatter', async () => {
    const dataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const mdPlain = `# Notes\n\n![photo](${dataUrl})`;

    await handleImportLocalMd({
      projectId: 'proj-1',
      files: [{ name: 'plain.md', content: mdPlain }],
    });

    const savedDoc = saveDocumentMock.mock.calls[0][0];
    expect(savedDoc.content.startsWith('---\n')).toBe(true);
    expect(savedDoc.content).toContain('![photo](magpie-img://md.1)');
    expect(savedDoc.content).not.toContain('data:image/jpeg;base64,');
  });

  it('FILE-05-02: YouTube capture does not race embedChunksForDoc against synthesizeYouTubeCapture', async () => {
    let resolveSynth!: () => void;
    synthesizeYouTubeCaptureMock.mockImplementation(() => new Promise<void>((r) => { resolveSynth = r; }));
    getDocumentMock.mockResolvedValue({
      id: 'doc-1',
      content: '---\nsynthesized: 1\n---\n# Video\n\n## Overview & Synthesized Notes\n\nSummary.',
    });
    scrapeTabViaContentScriptMock.mockResolvedValue({
      kind: 'youtube',
      title: 'Test Video',
      author: 'Channel',
      url: 'https://www.youtube.com/watch?v=abc123',
      markdown: '## Transcript\n\nRaw transcript words here.',
      wordCount: 6,
    });

    await captureTab({ id: 1, url: 'https://www.youtube.com/watch?v=abc123' } as chrome.tabs.Tab, 'proj-1');
    await flushMicrotasks();

    // While synthesis is still running, raw background embedding MUST NOT start.
    expect(synthesizeYouTubeCaptureMock).toHaveBeenCalledTimes(1);
    expect(embedChunksForDocMock).not.toHaveBeenCalled();

    // Once synthesis finishes and updated content is present, still do not overwrite with raw embed,
    // and reset the session/library indexes so no stale raw chunks linger.
    resolveSynth();
    await flushMicrotasks();

    expect(embedChunksForDocMock).not.toHaveBeenCalled();
    expect(resetSessionIndexMock).toHaveBeenCalledWith('proj-1');
    expect(resetLibraryIndexMock).toHaveBeenCalledTimes(1);
  });

  it('FILE-05-02: YouTube capture falls back to embedChunksForDoc only after synthesis fails or returns empty', async () => {
    synthesizeYouTubeCaptureMock.mockResolvedValue(undefined);
    getDocumentMock.mockResolvedValue({
      id: 'doc-1',
      content: '---\ntype: youtube\n---\n## Transcript\n\nRaw transcript only.',
    });
    scrapeTabViaContentScriptMock.mockResolvedValue({
      kind: 'youtube',
      title: 'Test Video',
      author: 'Channel',
      url: 'https://www.youtube.com/watch?v=fallback1',
      markdown: '## Transcript\n\nRaw transcript only.',
      wordCount: 5,
    });

    await captureTab({ id: 1, url: 'https://www.youtube.com/watch?v=fallback1' } as chrome.tabs.Tab, 'proj-1');
    await flushMicrotasks();

    expect(synthesizeYouTubeCaptureMock).toHaveBeenCalledTimes(1);
    expect(embedChunksForDocMock).toHaveBeenCalledTimes(1);
    expect(embedChunksForDocMock).toHaveBeenCalledWith('doc-1');
    expect(resetSessionIndexMock).toHaveBeenCalledWith('proj-1');
    expect(addChunksToVectorStoreMock).toHaveBeenCalledWith('proj-1', expect.any(Array));
  });

  it('FILE-05-02: non-YouTube web captures still run background embedding without synthesis', async () => {
    scrapeTabViaContentScriptMock.mockResolvedValue({
      kind: 'article',
      title: 'Regular Article',
      url: 'https://example.com/post',
      markdown: '# Regular Article\n\nSome content.',
      wordCount: 5,
    });

    await captureTab({ id: 2, url: 'https://example.com/post' } as chrome.tabs.Tab, 'proj-1');
    await flushMicrotasks();

    expect(synthesizeYouTubeCaptureMock).not.toHaveBeenCalled();
    expect(embedChunksForDocMock).toHaveBeenCalledWith('doc-1');
  });

  it('FILE-05-03: captureSelectionFromContextMenu passes empty url so repeated selections on the same page are not deduplicated away', async () => {
    let seq = 0;
    saveDocumentMock.mockImplementation(async (doc: any, chunks: any[]) => {
      seq++;
      return { id: `sel-${seq}`, chunks: chunks.map((c, i) => ({ ...c, id: `c${seq}-${i}`, docId: `sel-${seq}` })), doc };
    });

    const tab = { title: 'Spec Page', url: 'https://example.com/spec', favIconUrl: 'https://example.com/fav.ico' } as chrome.tabs.Tab;
    await captureSelectionFromContextMenu('First highlighted passage', tab);
    await captureSelectionFromContextMenu('Second highlighted passage', tab);

    expect(saveDocumentMock).toHaveBeenCalledTimes(2);
    for (const [savedDoc] of saveDocumentMock.mock.calls) {
      expect(savedDoc.url).toBe('');
      expect(savedDoc.content).toContain('source: "https://example.com/spec"');
      expect(savedDoc.content).toContain('[https://example.com/spec](https://example.com/spec)');
    }
    expect(linkDocumentToProjectMock).toHaveBeenCalledWith('proj-1', 'sel-1');
    expect(linkDocumentToProjectMock).toHaveBeenCalledWith('proj-1', 'sel-2');
  });
});
