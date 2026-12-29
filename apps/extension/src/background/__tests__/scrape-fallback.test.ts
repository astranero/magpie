import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchText: vi.fn(),
  isJinaEnabled: vi.fn(),
  parseHtmlOffscreen: vi.fn(),
  recoverViaDoi: vi.fn(),
  pdfUrlToBody: vi.fn(),
  pdfBase64ToBody: vi.fn(),
  fetchViaJina: vi.fn(),
  resolveLinkTarget: vi.fn(),
  saveDocument: vi.fn(),
  linkDocumentToProject: vi.fn(),
  addChunksToVectorStore: vi.fn(),
  saveDocImages: vi.fn(),
  sendTabMessage: vi.fn(),
}));

vi.mock('../../lib/db', () => ({
  saveDocument: (...a: unknown[]) => mocks.saveDocument(...a),
  getDocument: vi.fn(),
  linkDocumentToProject: (...a: unknown[]) => mocks.linkDocumentToProject(...a),
  saveDocImages: (...a: unknown[]) => mocks.saveDocImages(...a),
  embedChunksForDoc: vi.fn(async () => []),
}));
vi.mock('../../lib/vector-store', () => ({
  addChunksToVectorStore: (...a: unknown[]) => mocks.addChunksToVectorStore(...a),
  invalidateDocInVectorStore: vi.fn(),
  resetSessionIndex: vi.fn(),
  resetLibraryIndex: vi.fn(),
}));
vi.mock('../../lib/pdf-parser', () => ({
  pdfUrlToBody: (...a: unknown[]) => mocks.pdfUrlToBody(...a),
  pdfOpfsToBody: vi.fn(),
  pdfBase64ToBody: (...a: unknown[]) => mocks.pdfBase64ToBody(...a),
  ensureOffscreen: vi.fn(),
}));
vi.mock('../../lib/research-store', () => ({
  getPage: vi.fn(async () => null),
  savePage: vi.fn(async () => {}),
}));
vi.mock('../../lib/offscreen-client', () => ({
  sendToOffscreen: vi.fn(async () => ({ ok: false })),
}));
vi.mock('../research/academic-api', () => ({
  recoverViaDoi: (...a: unknown[]) => mocks.recoverViaDoi(...a),
}));
vi.mock('../research/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../research/fetch-utils')>();
  return {
    ...actual,
    fetchText: (...a: unknown[]) => mocks.fetchText(...a),
    isJinaEnabled: (...a: unknown[]) => mocks.isJinaEnabled(...a),
    parseHtmlOffscreen: (...a: unknown[]) => mocks.parseHtmlOffscreen(...a),
  };
});
vi.mock('../sw/state', () => ({
  notifyImportProgress: vi.fn(),
  notifySidepanelSync: vi.fn(),
  flashBadge: vi.fn(),
}));
vi.mock('../sw/media-utils', () => ({
  dataUrlToBlob: vi.fn(async () => new Blob(['img'])),
  fetchViaJina: (...a: unknown[]) => mocks.fetchViaJina(...a),
  imageToText: vi.fn(),
  resolveLinkTarget: (...a: unknown[]) => mocks.resolveLinkTarget(...a),
  urlIsPdf: vi.fn(async () => false),
}));
vi.mock('../sw/page-context', () => ({
  scrapeTabViaContentScript: vi.fn(async () => null),
}));
vi.mock('../sw/drive-sync', () => ({
  handleSyncToDrive: vi.fn(async () => ({})),
}));
vi.mock('../sw/youtube-synthesis', () => ({
  synthesizeYouTubeCapture: vi.fn(async () => undefined),
}));

import { extractDoi } from '../../lib/quality-gate';
import { scrapeUrl } from '../research/web-gathering';
import { captureTab } from '../sw/capture-import';

const GOOD_PROSE =
  'Empirical analysis of distributed consensus protocols across wide-area networks demonstrates ' +
  'significant latency variance under packet loss and leader election churn. The authors evaluate ' +
  'three replication topologies across twelve geographic regions and document recovery times under ' +
  'asymmetric network partitions, message reordering, and transient node failures in production ' +
  'storage clusters running mixed read-heavy and write-heavy transactional workloads.';

describe('extractDoi utility', () => {
  it('extracts DOI from plain DOI URL', () => {
    expect(extractDoi('https://doi.org/10.1234/abcd.ef')).toBe('10.1234/abcd.ef');
  });
  it('extracts DOI from publisher URL', () => {
    expect(extractDoi('https://dl.acm.org/doi/10.1145/3583133.3596373')).toBe('10.1145/3583133.3596373');
  });
  it('returns null if no DOI', () => {
    expect(extractDoi('https://example.com/page')).toBeNull();
  });
  it('trims trailing punctuation', () => {
    expect(extractDoi('https://doi.org/10.1234/abcd.ef.')).toBe('10.1234/abcd.ef');
  });
});

describe('scrapeUrl fallback transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isJinaEnabled.mockResolvedValue(true);
    mocks.recoverViaDoi.mockResolvedValue(null);
    mocks.parseHtmlOffscreen.mockResolvedValue(null);
  });

  it('uses Jina Reader when it returns quality content and skips local HTML fetch', async () => {
    mocks.fetchText.mockResolvedValueOnce(`Title: Consensus Study\nMarkdown Content:\n${GOOD_PROSE}`);

    const page = await scrapeUrl('https://example.com/study');
    expect(page).not.toBeNull();
    expect(page!.title).toBe('Consensus Study');
    expect(page!.markdown).toContain('distributed consensus protocols');
    expect(mocks.fetchText).toHaveBeenCalledTimes(1);
    expect(mocks.fetchText.mock.calls[0][0]).toBe('https://r.jina.ai/https://example.com/study');
    expect(mocks.parseHtmlOffscreen).not.toHaveBeenCalled();
  });

  it('falls back from failed Jina Reader to direct HTML fetch and offscreen parse', async () => {
    mocks.fetchText
      .mockRejectedValueOnce(new Error('Jina 502'))
      .mockResolvedValueOnce('<html><body><article>raw html</article></body></html>');
    mocks.parseHtmlOffscreen.mockResolvedValueOnce({
      title: 'Direct Parsed Article',
      markdown: GOOD_PROSE,
      wordCount: 40,
    });

    const page = await scrapeUrl('https://example.com/direct');
    expect(page).toEqual({
      title: 'Direct Parsed Article',
      markdown: GOOD_PROSE,
      wordCount: 40,
    });
    expect(mocks.fetchText).toHaveBeenNthCalledWith(1, 'https://r.jina.ai/https://example.com/direct', 8000, undefined);
    expect(mocks.fetchText).toHaveBeenNthCalledWith(2, 'https://example.com/direct', 15000, undefined);
    expect(mocks.parseHtmlOffscreen).toHaveBeenCalledTimes(1);
  });

  it('returns null when both Jina and local HTML fail quality gate without a DOI', async () => {
    mocks.fetchText
      .mockResolvedValueOnce('short')
      .mockResolvedValueOnce('<html><body>Access denied</body></html>');
    mocks.parseHtmlOffscreen.mockResolvedValueOnce({
      title: 'Just a moment...',
      markdown: 'Enable JavaScript and cookies to continue',
      wordCount: 6,
    });

    const page = await scrapeUrl('https://example.com/gated');
    expect(page).toBeNull();
    expect(mocks.recoverViaDoi).not.toHaveBeenCalled();
  });

  it('recovers via DOI when scraped page fails quality gate', async () => {
    mocks.fetchText.mockRejectedValue(new Error('403 forbidden'));
    mocks.recoverViaDoi.mockResolvedValueOnce({
      title: 'Recovered Paper',
      markdown: GOOD_PROSE,
      wordCount: 40,
    });

    const url = 'https://publisher.example.org/doi/10.1234/study.2026';
    const page = await scrapeUrl(url);
    expect(page?.title).toBe('Recovered Paper');
    expect(mocks.recoverViaDoi).toHaveBeenCalledWith('10.1234/study.2026', url, undefined);
  });

  it('short-circuits Cloudflare-gated publisher URLs straight to DOI recovery', async () => {
    mocks.recoverViaDoi.mockResolvedValueOnce({
      title: 'ACM Paper',
      markdown: GOOD_PROSE,
      wordCount: 40,
    });

    const url = 'https://dl.acm.org/doi/10.1145/3583133.3596373';
    const page = await scrapeUrl(url);
    expect(page?.title).toBe('ACM Paper');
    expect(mocks.fetchText).not.toHaveBeenCalled();
    expect(mocks.recoverViaDoi).toHaveBeenCalledWith('10.1145/3583133.3596373', url, undefined);
  });
});

describe('captureTab PDF fallback chain (capturePdfUrl)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveLinkTarget.mockResolvedValue('proj-1');
    mocks.saveDocument.mockImplementation(async (doc: any, chunks: any[]) => ({
      id: 'pdf-doc-1',
      chunks: chunks.map((c, i) => ({ ...c, id: `c${i}`, docId: 'pdf-doc-1' })),
      doc,
    }));
    mocks.linkDocumentToProject.mockResolvedValue(undefined);
    mocks.addChunksToVectorStore.mockResolvedValue(undefined);
    mocks.saveDocImages.mockResolvedValue(undefined);
    (globalThis as any).chrome = {
      runtime: { lastError: undefined },
      tabs: {
        sendMessage: (...args: unknown[]) => mocks.sendTabMessage(...args),
      },
    };
  });

  const pdfTab = {
    id: 7,
    url: 'https://papers.example.org/consensus.pdf',
    title: 'Consensus Paper.pdf',
    favIconUrl: '',
  } as chrome.tabs.Tab;

  it('saves directly when local pdfUrlToBody extracts enough text without calling tab or Jina', async () => {
    mocks.pdfUrlToBody.mockResolvedValueOnce(`## Page 1\n\n${GOOD_PROSE}`);

    const res = await captureTab(pdfTab, 'proj-1');
    expect(res.docId).toBe('pdf-doc-1');
    expect(res.title).toBe('Consensus Paper');
    expect(mocks.sendTabMessage).not.toHaveBeenCalled();
    expect(mocks.fetchViaJina).not.toHaveBeenCalled();
  });

  it('falls back to in-tab EXTRACT_PDF + pdfBase64ToBody when local pdfUrlToBody fails', async () => {
    mocks.pdfUrlToBody.mockRejectedValueOnce(new Error('HTTP 403'));
    mocks.sendTabMessage.mockImplementationOnce((_tabId: number, _msg: unknown, cb: (r: unknown) => void) => {
      cb({ ok: true, base64: 'JVBERi0xLjQ=' });
    });
    mocks.pdfBase64ToBody.mockResolvedValueOnce(`## Page 1\n\n${GOOD_PROSE}`);

    const res = await captureTab(pdfTab, 'proj-1');
    expect(res.docId).toBe('pdf-doc-1');
    expect(mocks.sendTabMessage).toHaveBeenCalledWith(
      7,
      { action: 'EXTRACT_PDF', url: pdfTab.url },
      expect.any(Function)
    );
    expect(mocks.pdfBase64ToBody).toHaveBeenCalledWith('JVBERi0xLjQ=', expect.any(Function), false, expect.any(Array));
    expect(mocks.fetchViaJina).not.toHaveBeenCalled();
  });

  it('falls back to Jina Reader when both local PDF parse and in-tab EXTRACT_PDF fail', async () => {
    mocks.pdfUrlToBody.mockResolvedValueOnce('## Page 1\n\n*(no extractable text)*');
    mocks.sendTabMessage.mockImplementationOnce((_tabId: number, _msg: unknown, cb: (r: unknown) => void) => {
      cb({ ok: false, error: 'CORS blocked' });
    });
    mocks.fetchViaJina.mockResolvedValueOnce(GOOD_PROSE);

    const res = await captureTab(pdfTab, 'proj-1');
    expect(res.docId).toBe('pdf-doc-1');
    expect(mocks.fetchViaJina).toHaveBeenCalledWith(pdfTab.url);
    expect(mocks.saveDocument.mock.calls[0][0].content).toContain('distributed consensus protocols');
  });

  it('throws descriptive error when local parse, in-tab EXTRACT_PDF, and Jina all fail', async () => {
    mocks.pdfUrlToBody.mockRejectedValueOnce(new Error('network error'));
    mocks.sendTabMessage.mockImplementationOnce((_tabId: number, _msg: unknown, cb: (r: unknown) => void) => {
      cb({ ok: false });
    });
    mocks.fetchViaJina.mockResolvedValueOnce('');

    await expect(captureTab(pdfTab, 'proj-1')).rejects.toThrow(/Could not read this PDF/i);
    expect(mocks.saveDocument).not.toHaveBeenCalled();
  });
});
