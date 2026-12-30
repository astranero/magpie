// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalDocument } from '../../types';
import {
  runExportChatTranscript,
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

  it('falls back to base64 PDF staging on Safari when OPFS createWritable is unavailable', async () => {
    const sent: Array<Record<string, unknown>> = [];
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb: (res: unknown) => void) => {
            sent.push(payload);
            cb({ success: true, accepted: true, total: 1 });
          },
          lastError: undefined,
        },
      },
    });
    // Simulate Safari 16.4–18.3 OPFS handle lacking createWritable()
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          getDirectory: vi.fn(async () => ({
            getFileHandle: vi.fn(async () => ({})),
            removeEntry: vi.fn(async () => {}),
          })),
        },
      },
    });

    const pdfBytes = new TextEncoder().encode('%PDF-1.7 safari-test');
    const pdfFile = new File([pdfBytes], 'safari-paper.pdf', { type: 'application/pdf' });
    Object.defineProperty(pdfFile, 'arrayBuffer', { value: async () => pdfBytes.buffer });

    const { ctx, toasts } = makeIOCtx();
    await runImportDroppedFiles(ctx, [pdfFile]);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ action: 'IMPORT_LOCAL_PDF', projectId: 'p1' });
    const files = sent[0].files as Array<{ name: string; base64?: string; opfsName?: string }>;
    expect(files[0].name).toBe('safari-paper.pdf');
    expect(files[0].opfsName).toBeUndefined();
    expect(atob(files[0].base64!)).toBe('%PDF-1.7 safari-test');
    expect(toasts.some((t) => t.type === 'success' && t.text.includes('1 PDF'))).toBe(true);
  });

  it('notifies when multiple images are dropped, handles unreadable markdown without skipping PDFs, and refuses blank chat exports', async () => {
    const sent: Array<Record<string, unknown>> = [];
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (payload: Record<string, unknown>, cb: (res: unknown) => void) => {
            sent.push(payload);
            cb({ success: true, accepted: true, total: 1 });
          },
          lastError: undefined,
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {},
    });

    // Multi-image drop shows skip notice
    const onAttachImage = vi.fn();
    const { ctx: imgCtx, toasts: imgToasts } = makeIOCtx();
    const img1 = new File(['1'], 'one.png', { type: 'image/png' });
    const img2 = new File(['2'], 'two.png', { type: 'image/png' });
    const img3 = new File(['3'], 'three.png', { type: 'image/png' });
    await runImportDroppedFiles(imgCtx, [img1, img2, img3], onAttachImage);
    expect(onAttachImage).toHaveBeenCalledTimes(1);
    expect(onAttachImage).toHaveBeenCalledWith(img1);
    expect(imgToasts).toEqual([
      { type: 'info', text: 'Attached one.png (1 image per message — 2 extra skipped)' },
    ]);

    // Unreadable markdown does NOT abort sibling PDF import
    const badMd = new File([''], 'locked.md', { type: 'text/markdown' });
    Object.defineProperty(badMd, 'text', { value: async () => { throw new Error('NotReadableError'); } });
    const pdfBytes = new TextEncoder().encode('%PDF-1.7 sibling');
    const pdfFile = new File([pdfBytes], 'sibling.pdf', { type: 'application/pdf' });
    Object.defineProperty(pdfFile, 'arrayBuffer', { value: async () => pdfBytes.buffer });

    const { ctx: mixCtx, toasts: mixToasts } = makeIOCtx();
    await runImportDroppedFiles(mixCtx, [badMd, pdfFile]);
    expect(mixToasts.some((t) => t.type === 'error' && t.text.includes('Failed to read dropped markdown'))).toBe(true);
    expect(sent.some((s) => s.action === 'IMPORT_LOCAL_PDF')).toBe(true);

    // Plan-only / empty-text chat refuses blank export
    const { ctx: emptyChatCtx, toasts: emptyChatToasts } = makeIOCtx();
    runExportChatTranscript(emptyChatCtx, [{ role: 'assistant', text: '' }, { role: 'system', text: '  ' }]);
    expect(emptyChatToasts).toEqual([{ type: 'error', text: 'Nothing to export in this chat yet.' }]);
  });
});
