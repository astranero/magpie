// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildMarkdownBundle,
  classifyDroppedFiles,
  collectMarkdownFromFileList,
  pickFilesViaInput,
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
});
