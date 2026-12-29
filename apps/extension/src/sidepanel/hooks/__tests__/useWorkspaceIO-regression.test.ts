import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../../i18n';
import type { LocalDocument } from '../../types';
import {
  allocateUniqueFileName,
  materializeDocImages,
  rewriteDocImageRefs,
  runExportWorkspaceToFolder,
  runImportPdfFiles,
  runSendImportedFiles,
  streamPdfsToOpfs,
  writeExportedDoc,
  writeExportedImages,
  type UseWorkspaceIOArgs,
} from '../useWorkspaceIO';

const originalChrome = globalThis.chrome;
const originalWindow = globalThis.window;
const originalNavigator = globalThis.navigator;

afterEach(async () => {
  await i18n.changeLanguage('en');
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: originalNavigator,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('rewriteDocImageRefs / materializeDocImages (FILE-37-001)', () => {
  it('does not suffer prefix collision between md.1 and md.10..md.12', () => {
    const imgs = Array.from({ length: 12 }, (_, i) => ({
      imgId: `md.${i + 1}`,
      dataUrl: i % 2 === 0 ? 'data:image/png;base64,AAA' : 'data:image/jpeg;base64,BBB',
    }));
    const markdown = imgs
      .map((im) => `![img ${im.imgId}](magpie-img://${im.imgId})`)
      .join('\n');

    const { content, images } = rewriteDocImageRefs('doc123456789', markdown, imgs);

    expect(images).toHaveLength(12);
    expect(content).toContain('![img md.1](images/doc12345-md.1.png)');
    expect(content).toContain('![img md.10](images/doc12345-md.10.jpg)');
    expect(content).toContain('![img md.11](images/doc12345-md.11.png)');
    expect(content).toContain('![img md.12](images/doc12345-md.12.jpg)');
    expect(content).not.toContain('.png0');
    expect(content).not.toContain('.png1');
    expect(content).not.toContain('.png2');
    expect(content).not.toContain('magpie-img://');
  });

  it('handles PDF figure IDs p1.1 and p1.10 in markdown titles and HTML img tags', () => {
    const imgs = [
      { imgId: 'p1.1', dataUrl: 'data:image/png;base64,AAA' },
      { imgId: 'p1.10', dataUrl: 'data:image/png;base64,BBB' },
    ];
    const input = [
      '![fig1](magpie-img://p1.1 "First")',
      '![fig10](magpie-img://p1.10 "Tenth")',
      '<img src="magpie-img://p1.10" alt="html">',
      '![missing](magpie-img://p1.99)',
    ].join('\n');

    const { content } = rewriteDocImageRefs('abcdef12345', input, imgs);

    expect(content).toBe([
      '![fig1](images/abcdef12-p1.1.png "First")',
      '![fig10](images/abcdef12-p1.10.png "Tenth")',
      '<img src="images/abcdef12-p1.10.png" alt="html">',
      '![missing](magpie-img://p1.99)',
    ].join('\n'));
  });

  it('fetches images via LIST_DOC_IMAGES and rewrites without prefix collision', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({
              success: true,
              images: [
                { imgId: 'md.1', dataUrl: 'data:image/png;base64,1' },
                { imgId: 'md.10', dataUrl: 'data:image/png;base64,10' },
              ],
            });
          },
          lastError: undefined,
        },
      },
    });

    const result = await materializeDocImages(
      'doc-0001-full',
      '![](magpie-img://md.1) and ![](magpie-img://md.10)'
    );
    expect(result.content).toBe(
      '![](images/doc-0001-md.1.png) and ![](images/doc-0001-md.10.png)'
    );
    expect(result.images).toHaveLength(2);
  });
});

function makeDoc(id: string, title: string, content: string): LocalDocument {
  return {
    id,
    title,
    url: '',
    wordCount: 10,
    capturedAt: '2026-01-01T00:00:00.000Z',
    syncedToDrive: false,
    content,
  };
}

interface FakeDir {
  handle: FileSystemDirectoryHandle;
  files: Map<string, string | Blob>;
  subdirs: Map<string, FakeDir>;
  removed: string[];
}

function makeFakeDir(name: string): FakeDir {
  const files = new Map<string, string | Blob>();
  const subdirs = new Map<string, FakeDir>();
  const removed: string[] = [];
  const handle = {
    name,
    getDirectoryHandle: vi.fn(async (subName: string) => {
      if (!subName) throw new TypeError('Empty directory name');
      let sub = subdirs.get(subName);
      if (!sub) {
        sub = makeFakeDir(subName);
        subdirs.set(subName, sub);
      }
      return sub.handle;
    }),
    getFileHandle: vi.fn(async (fileName: string) => ({
      createWritable: vi.fn(async () => ({
        write: vi.fn(async (data: string | Blob) => { files.set(fileName, data); }),
        close: vi.fn(async () => {}),
        abort: vi.fn(async () => {}),
      })),
    })),
    removeEntry: vi.fn(async (entryName: string) => {
      removed.push(entryName);
      files.delete(entryName);
    }),
  } as unknown as FileSystemDirectoryHandle;
  return { handle, files, subdirs, removed };
}

function makeIOCtx(overrides: Partial<UseWorkspaceIOArgs> = {}) {
  const toasts: Array<{ type: string; text: string }> = [];
  const loadDocuments = vi.fn(async (_projectId: string) => {});
  const setImporting = vi.fn();
  const ctx: UseWorkspaceIOArgs = {
    activeProjectId: 'p1',
    projects: [{ id: 'p1', title: 'Research', createdAt: '', updatedAt: '' }],
    documents: [],
    showToast: (type, text) => toasts.push({ type, text }),
    loadDocuments,
    setImporting,
    ...overrides,
  };
  return { ctx, toasts, loadDocuments, setImporting };
}

describe('workspace export title fallback, collision disambiguation, and i18n (FILE-37-FILE-37-002, FILE-37-FILE-37-003, XC-12-XC-12-03)', () => {
  it('falls back to "workspace" for non-ASCII/emoji titles and disambiguates colliding filenames', async () => {
    const rootDir = makeFakeDir('Exports');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { showDirectoryPicker: vi.fn(async () => rootDir.handle) },
    });

    const { ctx, toasts } = makeIOCtx({
      projects: [{ id: 'p1', title: '研究 📚', createdAt: '', updatedAt: '' }],
      documents: [
        makeDoc('doc-aaa111', 'Notes', '# First note'),
        makeDoc('doc-bbb222', 'notes', '# Second note'),
        makeDoc('doc-ccc333', 'Notes', '# Third note'),
      ],
    });

    await runExportWorkspaceToFolder(ctx);

    const wsSub = rootDir.subdirs.get('workspace');
    expect(wsSub).toBeDefined();
    expect(wsSub!.files.size).toBe(3);
    expect(Array.from(wsSub!.files.values())).toEqual(['# First note', '# Second note', '# Third note']);
    expect(toasts[0]).toEqual({
      type: 'success',
      text: 'Exported 3 file(s) to Exports/workspace/',
    });
  });

  it('uses toast.exportSuccess i18n translation in Finnish', async () => {
    await i18n.changeLanguage('fi');
    const rootDir = makeFakeDir('Kansio');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { showDirectoryPicker: vi.fn(async () => rootDir.handle) },
    });

    const { ctx, toasts } = makeIOCtx({
      projects: [{ id: 'p1', title: 'Alpha', createdAt: '', updatedAt: '' }],
      documents: [makeDoc('d1', 'Doc', '# Hello')],
    });
    await runExportWorkspaceToFolder(ctx);

    expect(toasts[0]).toEqual({
      type: 'success',
      text: 'Viety 1 tiedosto(a) kansioon Kansio/Alpha/',
    });
  });

  it('allocateUniqueFileName guarantees unique case-insensitive names', () => {
    const used = new Set<string>();
    const a = allocateUniqueFileName('Report', 'id-111111', used);
    const b = allocateUniqueFileName('report', 'id-111111', used);
    const c = allocateUniqueFileName('REPORT', 'id-111111', used);
    expect(new Set([a.toLowerCase(), b.toLowerCase(), c.toLowerCase()]).size).toBe(3);
  });
});

describe('writable stream abort & OPFS cleanup on failures (FILE-37-FILE-37-004 & FILE-37-FILE-37-005)', () => {
  it('fetches image before createWritable and aborts writable if write fails', async () => {
    const createWritable = vi.fn();
    const imgDir = {
      getFileHandle: vi.fn(async () => ({ createWritable })),
    };
    const wsDir = {
      getDirectoryHandle: vi.fn(async () => imgDir),
    } as unknown as FileSystemDirectoryHandle;

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('bad data url'); }));
    const count = await writeExportedImages(wsDir, [{ name: 'bad.png', dataUrl: 'data:broken' }]);
    expect(count).toBe(0);
    expect(createWritable).not.toHaveBeenCalled();

    // Now test write() throwing calls abort()
    const abort = vi.fn(async () => {});
    const badFileHandle = {
      createWritable: vi.fn(async () => ({
        write: vi.fn(async () => { throw new Error('quota exceeded'); }),
        close: vi.fn(async () => {}),
        abort,
      })),
    };
    const docDir = {
      getFileHandle: vi.fn(async () => badFileHandle),
    } as unknown as FileSystemDirectoryHandle;

    const res = await writeExportedDoc(docDir, { id: 'd1', name: 'Fail', content: 'text' });
    expect(res.written).toBe(0);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it('aborts writable and removes prior staged OPFS files when streamPdfsToOpfs fails mid-loop', async () => {
    const abort2 = vi.fn(async () => {});
    const removed: string[] = [];
    let callIdx = 0;
    const opfsRoot = {
      getFileHandle: vi.fn(async () => {
        callIdx++;
        if (callIdx === 1) {
          return {
            createWritable: vi.fn(async () => ({
              write: vi.fn(async () => {}),
              close: vi.fn(async () => {}),
              abort: vi.fn(async () => {}),
            })),
          };
        }
        return {
          createWritable: vi.fn(async () => ({
            write: vi.fn(async () => { throw new Error('disk full'); }),
            close: vi.fn(async () => {}),
            abort: abort2,
          })),
        };
      }),
      removeEntry: vi.fn(async (name: string) => { removed.push(name); }),
    };

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { storage: { getDirectory: vi.fn(async () => opfsRoot) } },
    });

    const handles = [
      { getFile: vi.fn(async () => ({ name: 'a.pdf', size: 100 })) },
      { getFile: vi.fn(async () => ({ name: 'b.pdf', size: 200 })) },
    ] as unknown as FileSystemFileHandle[];

    await expect(streamPdfsToOpfs(handles)).rejects.toThrow('disk full');
    expect(abort2).toHaveBeenCalledTimes(1);
    expect(removed).toHaveLength(2);
  });

  it('toggles importing lock, awaits IMPORT_LOCAL_PDF, and removes OPFS files on dispatch failure', async () => {
    const opfsRoot = makeFakeDir('opfs');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { storage: { getDirectory: vi.fn(async () => opfsRoot.handle) } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        showOpenFilePicker: vi.fn(async () => [
          { getFile: vi.fn(async () => ({ name: 'paper.pdf', size: 50_000 })) },
        ]),
      },
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_p: unknown, cb: (r: unknown) => void) =>
            cb({ success: false, error: 'Service worker busy' }),
          lastError: undefined,
        },
      },
    });

    const { ctx, toasts, setImporting } = makeIOCtx();
    await runImportPdfFiles(ctx);

    expect(setImporting).toHaveBeenNthCalledWith(1, true);
    expect(setImporting).toHaveBeenLastCalledWith(false);
    expect(opfsRoot.removed).toHaveLength(1);
    expect(toasts).toEqual([{ type: 'error', text: 'Service worker busy' }]);
  });

  it('XC-09-XC-09-04: removes staged OPFS files if IMPORT_LOCAL_PDF dispatch throws synchronously', async () => {
    const opfsRoot = makeFakeDir('opfs');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { storage: { getDirectory: vi.fn(async () => opfsRoot.handle) } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        showOpenFilePicker: vi.fn(async () => [
          { getFile: vi.fn(async () => ({ name: 'paper.pdf', size: 50_000 })) },
        ]),
      },
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: () => { throw new Error('Extension context invalidated'); },
          lastError: undefined,
        },
      },
    });

    const { ctx, toasts } = makeIOCtx();
    await runImportPdfFiles(ctx);

    expect(opfsRoot.removed).toHaveLength(1);
    expect(toasts).toEqual([{ type: 'error', text: 'Extension context invalidated' }]);
  });
});

describe('runSendImportedFiles failure reporting (FILE-37-FILE-37-006)', () => {
  it('shows error toast and skips loadDocuments when 0 markdown files import', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_p: unknown, cb: (r: unknown) => void) =>
            cb({ success: true, imported: 0, errors: ['bad.md: Invalid UTF-8'] }),
          lastError: undefined,
        },
      },
    });

    const { ctx, toasts, loadDocuments } = makeIOCtx();
    await runSendImportedFiles(ctx, [{ name: 'bad.md', content: '' }]);

    const lastToast = toasts[toasts.length - 1];
    expect(lastToast.type).toBe('error');
    expect(lastToast.text).toContain('Failed to import 1 markdown file(s)');
    expect(lastToast.text).toContain('bad.md: Invalid UTF-8');
    expect(loadDocuments).not.toHaveBeenCalled();
  });

  it('surfaces partial failures while still reloading documents when some files succeed', async () => {
    let idx = 0;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_p: unknown, cb: (r: unknown) => void) => {
            idx++;
            if (idx === 1) cb({ success: true, imported: 1, errors: [] });
            else cb({ success: false, error: 'DB quota full' });
          },
          lastError: undefined,
        },
      },
    });

    const { ctx, toasts, loadDocuments } = makeIOCtx();
    await runSendImportedFiles(ctx, [
      { name: 'ok.md', content: '# OK' },
      { name: 'fail.md', content: '# Fail' },
    ]);

    const lastToast = toasts[toasts.length - 1];
    expect(lastToast.type).toBe('error');
    expect(lastToast.text).toContain('Imported 1/2 markdown file(s) — 1 failed');
    expect(lastToast.text).toContain('DB quota full');
    expect(loadDocuments).toHaveBeenCalledWith('p1');
  });
});
