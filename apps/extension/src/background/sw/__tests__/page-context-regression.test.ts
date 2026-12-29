import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pdfUrlToBody: vi.fn(),
  fetchViaJina: vi.fn(),
  imageToText: vi.fn(),
  urlIsPdf: vi.fn(),
}));

vi.mock('../../../lib/pdf-parser', () => ({
  pdfUrlToBody: mocks.pdfUrlToBody,
}));

vi.mock('../media-utils', () => ({
  fetchViaJina: mocks.fetchViaJina,
  imageToText: mocks.imageToText,
  urlIsPdf: mocks.urlIsPdf,
}));

import { getPageContext, pageContextCache, type ScrapedPage } from '../page-context';

describe('getPageContext PDF viewer pdfUrl handling (FILE-36-FILE-36-06)', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;

  function mockActiveTab(tab: Partial<chrome.tabs.Tab>, scraped: ScrapedPage | null) {
    g.chrome = {
      runtime: { lastError: undefined },
      tabs: {
        query: vi.fn(async () => [tab]),
        sendMessage: vi.fn((_tabId: number, _msg: unknown, cb: (res: unknown) => void) => {
          cb(scraped);
        }),
      },
      scripting: {
        executeScript: vi.fn(async () => []),
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    pageContextCache.clear();
    mocks.urlIsPdf.mockResolvedValue(false);
    mocks.fetchViaJina.mockRejectedValue(new Error('jina unavailable'));
  });

  afterEach(() => {
    g.chrome = originalChrome;
    pageContextCache.clear();
  });

  it('parses scraped.pdfUrl instead of returning PDF viewer HTML boilerplate', async () => {
    const viewerUrl = 'https://dl.acm.org/doi/epdf/10.1145/1234567';
    const pdfUrl = 'https://dl.acm.org/doi/pdf/10.1145/1234567';
    const parsedPdf = '## Page 1\n\nThis paper introduces a novel transformer architecture with linear-time attention over long documents.';

    mockActiveTab(
      { id: 10, url: viewerUrl, title: 'Linear Attention Paper' },
      {
        title: 'Linear Attention Paper',
        url: viewerUrl,
        favicon: '',
        markdown: 'Download PDF | Zoom In | Zoom Out | Page 1 of 12 | ACM Digital Library Viewer Chrome',
        wordCount: 14,
        pdfUrl,
      }
    );
    mocks.pdfUrlToBody.mockResolvedValue(parsedPdf);

    const ctx = await getPageContext();

    expect(mocks.pdfUrlToBody).toHaveBeenCalledWith(pdfUrl, mocks.imageToText);
    expect(ctx).toEqual({
      title: 'Linear Attention Paper',
      url: pdfUrl,
      markdown: parsedPdf,
    });
    // Cached under the tab URL so subsequent chat turns hit cache
    expect(pageContextCache.get(viewerUrl)?.ctx).toEqual(ctx);
  });

  it('falls back to scraped.markdown when resolvePdfPageContext fails for scraped.pdfUrl', async () => {
    const viewerUrl = 'https://publisher.example.com/doi/epdf/10.1000/paywalled';
    const pdfUrl = 'https://publisher.example.com/doi/pdf/10.1000/paywalled';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      mockActiveTab(
        { id: 11, url: viewerUrl, title: 'Paywalled Paper' },
        {
          title: 'Paywalled Paper',
          url: viewerUrl,
          favicon: '',
          markdown: 'Abstract and fallback viewer text',
          wordCount: 5,
          pdfUrl,
        }
      );
      mocks.pdfUrlToBody.mockRejectedValue(new Error('HTTP 403'));

      const ctx = await getPageContext();

      expect(mocks.pdfUrlToBody).toHaveBeenCalledWith(pdfUrl, mocks.imageToText);
      expect(ctx).toEqual({
        title: 'Paywalled Paper',
        url: viewerUrl,
        markdown: 'Abstract and fallback viewer text',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('ignores non-http(s) scraped.pdfUrl schemes', async () => {
    const pageUrl = 'https://example.com/article';
    mockActiveTab(
      { id: 12, url: pageUrl, title: 'Normal Page' },
      {
        title: 'Normal Page',
        url: pageUrl,
        favicon: '',
        markdown: 'Regular article body',
        wordCount: 3,
        pdfUrl: 'file:///etc/passwd',
      }
    );

    const ctx = await getPageContext();

    expect(mocks.pdfUrlToBody).not.toHaveBeenCalled();
    expect(ctx).toEqual({
      title: 'Normal Page',
      url: pageUrl,
      markdown: 'Regular article body',
    });
  });

  it('does not re-fetch tab.url as PDF when scraped.pdfUrl already equaled tab.url and failed', async () => {
    const viewerUrl = 'https://arxiv.org/pdf/2401.99999';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      mockActiveTab(
        { id: 13, url: viewerUrl, title: 'ArXiv Paper' },
        {
          title: 'ArXiv Paper',
          url: viewerUrl,
          favicon: '',
          markdown: '',
          wordCount: 0,
          pdfUrl: viewerUrl,
        }
      );
      mocks.pdfUrlToBody.mockRejectedValue(new Error('network error'));
      mocks.urlIsPdf.mockResolvedValue(true);

      const ctx = await getPageContext();

      expect(ctx).toBeNull();
      expect(mocks.pdfUrlToBody).toHaveBeenCalledTimes(1);
      expect(mocks.urlIsPdf).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
