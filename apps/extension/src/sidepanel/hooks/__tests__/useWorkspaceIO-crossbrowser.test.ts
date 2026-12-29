// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument } from '../../types';
import {
  runExportWorkspaceToFolder,
  runImportDroppedFiles,
  type UseWorkspaceIOArgs,
} from '../useWorkspaceIO';

const originalChrome = globalThis.chrome;
const originalNavigator = globalThis.navigator;

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', { configurable: true, writable: true, value: originalChrome });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: originalNavigator });
  vi.restoreAllMocks();
});

function makeDoc(id: string, title: string, content: string): LocalDocument {
  return {
    id,
    title,
    url: 'https://example.com/' + id,
    wordCount: 12,
    capturedAt: '2026-06-01T10:00:00.000Z',
    syncedToDrive: false,
    content,
  };
}

function makeIOCtx(overrides: Partial<UseWorkspaceIOArgs> = {}) {
  const toasts: Array<{ type: string; text: string }> = [];
  const loadDocuments = vi.fn(async () => {});
  const setImporting = vi.fn();
  const ctx: UseWorkspaceIOArgs = {
    activeProjectId: 'p1',
    projects: [{ id: 'p1', title: 'Battery Notes', createdAt: '', updatedAt: '' }],
    documents: [],
    showToast: (type, text) => toasts.push({ type, text }),
    loadDocuments,
    setImporting,
    ...overrides,
  };
  return { ctx, toasts, loadDocuments, setImporting };
}

describe('cross-browser export fallback & drag-drop routing', () => {
  it('downloads a Markdown bundle on browsers without showDirectoryPicker (Firefox/Safari)', async () => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => 'blob:mock-export');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const { ctx, toasts } = makeIOCtx({
        documents: [makeDoc('d1', 'Summary', '# Summary\n\nKey finding.')],
      });

      await runExportWorkspaceToFolder(ctx);

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(toasts).toEqual([{ type: 'success', text: 'Exported 1 source(s) as Battery Notes-export.md' }]);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: origCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: origRevoke });
    }
  });

  it('routes dropped markdown, image, and unsupported files cleanly', async () => {
    const sent: unknown[] = [];
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: unknown, cb: (res: unknown) => void) => {
            sent.push(payload);
            cb({ success: true, imported: 1, errors: [] });
          },
          lastError: undefined,
        },
      },
    });

    const onAttachImage = vi.fn();
    const { ctx, toasts } = makeIOCtx();
    const mdFile = new File(['# Dropped Note'], 'note.md', { type: 'text/markdown' });
    const imgFile = new File(['PNGDATA'], 'shot.png', { type: 'image/png' });

    await runImportDroppedFiles(ctx, [mdFile, imgFile], onAttachImage);

    expect(onAttachImage).toHaveBeenCalledWith(imgFile);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ action: 'IMPORT_LOCAL_MD', projectId: 'p1' });
    expect(toasts.some((t) => t.type === 'success' && t.text.includes('Imported 1/1'))).toBe(true);

    // Unsupported-only drop shows clear hint
    const { ctx: ctx2, toasts: toasts2 } = makeIOCtx();
    const exeFile = new File(['bin'], 'app.bin', { type: 'application/octet-stream' });
    await runImportDroppedFiles(ctx2, [exeFile]);
    expect(toasts2).toEqual([
      { type: 'error', text: 'Drop .pdf, .md, or image files to add them to Vesper.' },
    ]);
  });
});
