import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPage: vi.fn(),
  pdfUrlToBody: vi.fn(),
  s2Fetch: vi.fn(),
  cleanPdfText: vi.fn(),
  isGarbledPdf: vi.fn(),
  buildCleanedPdfDoc: vi.fn((c: string, r: string) => `${c}\n## Raw PDF extraction\n${r}`),
}));

vi.mock('../../../lib/research-store', () => ({
  getPage: mocks.getPage,
}));
vi.mock('../../../lib/pdf-parser', () => ({
  pdfUrlToBody: mocks.pdfUrlToBody,
}));
vi.mock('../../../lib/crash-log', () => ({
  crumb: vi.fn(),
}));
vi.mock('../fetch-utils', () => ({
  s2Fetch: mocks.s2Fetch,
}));
vi.mock('../pdf-quality', () => ({
  cleanPdfText: mocks.cleanPdfText,
  isGarbledPdf: mocks.isGarbledPdf,
  buildCleanedPdfDoc: mocks.buildCleanedPdfDoc,
}));

import { fetchArxivFullText, recoverViaDoi } from '../academic-api';

describe('academic-api regressions (FILE-45-FILE-45-5 & FILE-45-FILE-45-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPage.mockResolvedValue(null);
    mocks.isGarbledPdf.mockReturnValue(false);
    mocks.s2Fetch.mockResolvedValue(null);
  });

  it('fetchArxivFullText propagates AbortError when signal is already aborted', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('User cancelled'), { name: 'AbortError' });
    ac.abort(err);

    await expect(fetchArxivFullText('2401.12345', ac.signal)).rejects.toThrow('User cancelled');
    expect(mocks.pdfUrlToBody).not.toHaveBeenCalled();
  });

  it('fetchArxivFullText rethrows abort instead of returning null when aborted during PDF parse', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Aborted mid-PDF'), { name: 'AbortError' });
    mocks.pdfUrlToBody.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(fetchArxivFullText('2401.12345', ac.signal)).rejects.toThrow('Aborted mid-PDF');
  });

  it('fetchArxivFullText rethrows abort when aborted during LLM PDF cleanup', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Aborted in cleanup'), { name: 'AbortError' });
    mocks.pdfUrlToBody.mockResolvedValue('Substantial extracted PDF body '.repeat(20));
    mocks.isGarbledPdf.mockReturnValue(true);
    mocks.cleanPdfText.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(fetchArxivFullText('2401.12345', ac.signal, vi.fn())).rejects.toThrow('Aborted in cleanup');
  });

  it('recoverViaDoi propagates abort from open-access arXiv PDF recovery instead of falling back', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Cancelled OA recovery'), { name: 'AbortError' });
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        title: 'Paper Title',
        locations: [{ pdf_url: 'https://arxiv.org/pdf/2401.99999' }],
      }),
    }));
    mocks.pdfUrlToBody.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(
      recoverViaDoi('10.1145/1234567.1234568', 'https://dl.acm.org/doi/10.1145/1234567.1234568', ac.signal)
    ).rejects.toThrow('Cancelled OA recovery');
    expect(mocks.s2Fetch).not.toHaveBeenCalled();
  });

  it('recoverViaDoi ignores empty-page placeholders in scanned non-arXiv PDFs and falls back to DOI abstract', async () => {
    const scannedPdf = Array.from(
      { length: 15 },
      (_, i) => `## Page ${i + 1}\n\n*(no extractable text)*`
    ).join('\n\n');
    expect(scannedPdf.trim().length).toBeGreaterThan(400);

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        title: 'Scanned Journal Paper',
        locations: [{ pdf_url: 'https://publisher.example.org/oa/paper.pdf' }],
      }),
    }));
    mocks.pdfUrlToBody.mockResolvedValue(scannedPdf);
    mocks.s2Fetch.mockResolvedValue({
      title: 'Scanned Journal Paper',
      abstract: 'Real abstract metadata recovered from Semantic Scholar.',
      year: 2025,
      authors: [{ name: 'Ada Lovelace' }],
      url: 'https://semanticscholar.org/paper/123',
      externalIds: { DOI: '10.1000/scanned-paper' },
    });

    const page = await recoverViaDoi('10.1000/scanned-paper', 'https://example.org/paper');
    expect(page).not.toBeNull();
    expect(page!.markdown).toContain('## Abstract');
    expect(page!.markdown).toContain('Real abstract metadata recovered from Semantic Scholar.');
    expect(page!.markdown).not.toContain('*(no extractable text)*');
  });

  it('recoverViaDoi returns full text when non-arXiv PDF has >400 chars of real text after stripping empty pages', async () => {
    const realText = 'Experimental evaluation demonstrates substantial throughput improvements across distributed workloads. '.repeat(6);
    const mixedPdf = `## Page 1\n\n*(no extractable text)*\n\n## Page 2\n\n${realText}`;

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        title: 'Readable OA Paper',
        locations: [{ pdf_url: 'https://repo.example.edu/paper.pdf' }],
      }),
    }));
    mocks.pdfUrlToBody.mockResolvedValue(mixedPdf);

    const page = await recoverViaDoi('10.1000/readable-paper', 'https://example.org/readable');
    expect(page).not.toBeNull();
    expect(page!.title).toBe('Readable OA Paper');
    expect(page!.markdown).toContain('Experimental evaluation demonstrates');
    expect(mocks.s2Fetch).not.toHaveBeenCalled();
  });
});
