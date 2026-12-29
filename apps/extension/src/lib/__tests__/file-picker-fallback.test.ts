// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildMarkdownBundle,
  classifyDroppedFiles,
  collectMarkdownFromFileList,
  extractPastedImage,
  MAX_BASE64_PDF_BYTES,
  pickFilesViaInput,
  stagePdfFilesAsBase64,
  triggerTextFileDownload,
} from '../file-picker-fallback';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

function makeFile(name: string, content: string, type = 'text/plain', relPath?: string): File {
  const f = new File([content], name, { type });
  if (relPath) {
    Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true });
  }
  return f;
}

describe('file-picker-fallback', () => {
  it('classifies dropped markdown, pdf, image, and unsupported files cleanly', () => {
    const md = makeFile('notes.md', '# Hi', 'text/markdown');
    const mdUpper = makeFile('README.MARKDOWN', '# Top', '');
    const pdf = makeFile('paper.pdf', '%PDF-1.7', 'application/pdf');
    const png = makeFile('chart.png', 'png', 'image/png');
    const zip = makeFile('archive.zip', 'zip', 'application/zip');

    const res = classifyDroppedFiles([md, mdUpper, pdf, png, zip]);
    expect(res.markdown.map(f => f.name)).toEqual(['notes.md', 'README.MARKDOWN']);
    expect(res.pdfs.map(f => f.name)).toEqual(['paper.pdf']);
    expect(res.images.map(f => f.name)).toEqual(['chart.png']);
    expect(res.unsupported.map(f => f.name)).toEqual(['archive.zip']);
  });

  it('collects markdown files from a flat/nested webkitdirectory FileList and inlines sibling images', async () => {
    const imgFile = makeFile('fig.png', 'FAKEPNG', 'image/png', 'vault/sub/fig.png');
    const mdFile = makeFile(
      'note.md',
      '# Study\n\n![diagram](./fig.png)',
      'text/markdown',
      'vault/sub/note.md'
    );
    const ignored = makeFile('ignore.txt', 'hello', 'text/plain', 'vault/ignore.txt');

    const collected = await collectMarkdownFromFileList([imgFile, mdFile, ignored]);
    expect(collected).toHaveLength(1);
    expect(collected[0].name).toBe('note.md');
    expect(collected[0].content).toContain('# Study');
    expect(collected[0].content).toMatch(/!\[diagram\]\(data:image\/png;base64,/);
  });

  it('builds a clean Obsidian-ready Markdown bundle for cross-browser workspace export', () => {
    const bundle = buildMarkdownBundle('Solid-State Batteries', [
      {
        title: 'Sulfide Roadmap',
        url: 'https://example.com/sulfide',
        capturedAt: '2026-05-01T12:00:00.000Z',
        content: '---\ntitle: Sulfide Roadmap\n---\n# Sulfide Roadmap\n\n12.4 mS/cm conductivity.',
      },
      {
        title: 'Local Notes',
        url: '',
        capturedAt: '2026-05-02T12:00:00.000Z',
        content: 'Plain notes without frontmatter.',
      },
    ]);

    expect(bundle).toContain('# Solid-State Batteries');
    expect(bundle).toContain('## Contents');
    expect(bundle).toContain('1. Sulfide Roadmap');
    expect(bundle).toContain('2. Local Notes');
    expect(bundle).toContain('## Sulfide Roadmap');
    expect(bundle).toContain('Source: https://example.com/sulfide');
    expect(bundle).toContain('12.4 mS/cm conductivity.');
    expect(bundle).not.toContain('title: Sulfide Roadmap\n---');
    expect(bundle).toContain('Plain notes without frontmatter.');
  });

  it('resolves picked files from hidden input change event and returns [] on cancel', async () => {
    const picked = makeFile('doc.md', '# Doc', 'text/markdown');
    let createdInput: HTMLInputElement | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'input') {
        createdInput = el as HTMLInputElement;
        vi.spyOn(createdInput, 'click').mockImplementation(() => {
          Object.defineProperty(createdInput, 'files', { value: [picked], configurable: true });
          createdInput!.dispatchEvent(new Event('change'));
        });
      }
      return el;
    }) as typeof document.createElement);

    const files = await pickFilesViaInput({ accept: '.md', multiple: true });
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('doc.md');
    expect(createdInput!.accept).toBe('.md');
    expect(createdInput!.multiple).toBe(true);

    // Cancel path
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'input') {
        const inp = el as HTMLInputElement;
        vi.spyOn(inp, 'click').mockImplementation(() => {
          inp.dispatchEvent(new Event('cancel'));
        });
      }
      return el;
    }) as typeof document.createElement);

    const cancelled = await pickFilesViaInput({ directory: true });
    expect(cancelled).toEqual([]);
  });

  it('does not race window.focus against slow directory enumeration when native cancel is supported', async () => {
    vi.useFakeTimers();
    const picked = makeFile('nested.md', '# Nested', 'text/markdown', 'dir/nested.md');
    let createdInput: HTMLInputElement | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'input') {
        createdInput = el as HTMLInputElement;
        Object.defineProperty(createdInput, 'oncancel', { value: null, configurable: true });
        vi.spyOn(createdInput, 'click').mockImplementation(() => {
          window.dispatchEvent(new Event('focus'));
        });
      }
      return el;
    }) as typeof document.createElement);

    try {
      const promise = pickFilesViaInput({ directory: true });
      // Even after 2s of directory enumeration, window.focus must NOT prematurely cancel!
      vi.advanceTimersByTime(2000);
      Object.defineProperty(createdInput, 'files', { value: [picked], configurable: true });
      createdInput!.dispatchEvent(new Event('change'));
      const files = await promise;
      expect(files.map((f) => f.name)).toEqual(['nested.md']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('appends and removes anchor on triggerTextFileDownload and defers URL revocation for Firefox/Safari', () => {
    vi.useFakeTimers();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => 'blob:dl-test');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    let wasConnectedDuringClick = false;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      wasConnectedDuringClick = this.isConnected;
    });

    try {
      triggerTextFileDownload('notes.md', '# Hello');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(wasConnectedDuringClick).toBe(true);
      expect(document.querySelector('a')).toBeNull();
      // Must NOT revoke synchronously or at 1s
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5_000);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:dl-test');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: origCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: origRevoke });
      vi.useRealTimers();
    }
  });

  it('extracts clipboard images from items or files while preserving rich-text paste', () => {
    const png = makeFile('shot.png', 'PNGDATA', 'image/png');

    // Safari/Firefox fallback via clipboardData.files when items is empty
    const safariPaste = { items: [], files: [png], getData: () => '' } as unknown as DataTransfer;
    expect(extractPastedImage(safariPaste)).toBe(png);

    // Rich text / spreadsheet copy (non-empty text/plain + thumbnail image) -> keep text paste
    const sheetPaste = {
      items: [{ type: 'image/png', getAsFile: () => png }],
      files: [],
      getData: (t: string) => (t === 'text/plain' ? 'Col1\tCol2\n12.4\t5 MPa' : ''),
    } as unknown as DataTransfer;
    expect(extractPastedImage(sheetPaste)).toBeNull();

    // macOS Finder file copy puts filename in text/plain -> still attach image!
    const finderPaste = {
      items: [{ type: 'image/png', getAsFile: () => png }],
      files: [png],
      getData: (t: string) => (t === 'text/plain' ? 'shot.png' : ''),
    } as unknown as DataTransfer;
    expect(extractPastedImage(finderPaste)).toBe(png);
  });

  it('stages small PDFs as base64 and rejects oversized PDFs past the 32 MB fallback limit', async () => {
    const pdf = makeFile('paper.pdf', '%PDF-1.7 hello', 'application/pdf');
    Object.defineProperty(pdf, 'arrayBuffer', {
      value: async () => new TextEncoder().encode('%PDF-1.7 hello').buffer,
    });
    const staged = await stagePdfFilesAsBase64([pdf]);
    expect(staged).toHaveLength(1);
    expect(staged[0].name).toBe('paper.pdf');
    expect(atob(staged[0].base64)).toBe('%PDF-1.7 hello');

    const huge = makeFile('huge.pdf', 'x', 'application/pdf');
    Object.defineProperty(huge, 'size', { value: MAX_BASE64_PDF_BYTES + 1 });
    await expect(stagePdfFilesAsBase64([huge])).rejects.toThrow(/32 MB/);
  });
});
