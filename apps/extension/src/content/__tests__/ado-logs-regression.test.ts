// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { findRawLogUrl, isLogLikePage, tryScrapeAdoBuildLogs, tryScrapeLogPage } from '../ado-logs';

function setDocumentContentType(ct: string): void {
  Object.defineProperty(document, 'contentType', {
    value: ct,
    configurable: true,
  });
}

function setPathname(pathname: string): void {
  window.history.replaceState({}, '', pathname);
}

describe('ado-logs log-page classification and raw-log content-type validation', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    setDocumentContentType('text/html');
    setPathname('/article/long-guide');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not hijack ordinary >500-line HTML articles as CI logs', async () => {
    const paragraphs = Array.from({ length: 650 }, (_, i) => `<p>Paragraph line ${i} of a normal web article.</p>`).join('\n');
    document.body.innerHTML = `<article><h1>Long Guide</h1>${paragraphs}</article>`;
    const totalText = Array.from({ length: 650 }, (_, i) => `Paragraph line ${i} of a normal web article.`).join('\n');

    expect(isLogLikePage(totalText)).toBe(false);
    expect(await tryScrapeLogPage()).toBeNull();
  });

  it('does not hijack API documentation with >20 <pre> blocks or inline <code> tags', async () => {
    const blocks = Array.from(
      { length: 25 },
      (_, i) =>
        `<h2>Method ${i}</h2>` +
        `<p>Detailed API explanation describing parameter semantics, return types, error codes, and usage examples for method ${i} in depth.</p>` +
        `<pre><code>fn${i}(arg)</code></pre>` +
        `<p>Use <code>optA</code>, <code>optB</code>, and <code>optC</code> carefully when invoking <code>fn${i}</code>.</p>`
    ).join('\n');
    document.body.innerHTML = `<main>${blocks}</main>`;
    const totalText = document.body.textContent || '';

    expect(isLogLikePage(totalText)).toBe(false);
    expect(await tryScrapeLogPage()).toBeNull();
  });

  it('does not hijack short prose pages with several inline <code> elements', async () => {
    document.body.innerHTML =
      `<article><p>Configure <code>host</code>, <code>port</code>, <code>timeout</code>, <code>retries</code>, ` +
      `<code>tls</code>, <code>caCert</code>, <code>logLevel</code>, and <code>workers</code> in your config file ` +
      `before deploying the service to production environments.</p></article>`;

    expect(isLogLikePage(document.body.textContent || '')).toBe(false);
    expect(await tryScrapeLogPage()).toBeNull();
  });

  it('does not hijack a normal page just because it has a "View as plain text" link', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    document.body.innerHTML = `<article><p>Ordinary documentation article.</p><a href="/plain.html">View as plain text</a></article>`;

    expect(await tryScrapeLogPage()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('captures text/plain documents as log pages', async () => {
    setDocumentContentType('text/plain');
    document.body.innerHTML = '<pre>2026-01-01 INFO build started\n2026-01-01 ERROR test failed</pre>';

    const res = await tryScrapeLogPage();
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('INFO build started');
    expect(res!.markdown).toContain('ERROR test failed');
  });

  it('captures pages genuinely dominated by a substantial <pre> log block (>60% text ratio)', async () => {
    const logLines = Array.from({ length: 40 }, (_, i) => `[00:00:${String(i).padStart(2, '0')}] step ${i} output line`).join('\n');
    document.body.innerHTML = `<header>Build #42</header><pre>${logLines}</pre>`;

    const res = await tryScrapeLogPage();
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('step 39 output line');
  });

  it('verifies text/plain-like content-type when fetching a raw log link on a CI viewer', async () => {
    const rawLogBody = '2026-01-01T00:00:00Z Starting job\n2026-01-01T00:00:05Z AssertionError: expected 1 to equal 2\n';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
      text: async () => rawLogBody,
    });
    vi.stubGlobal('fetch', fetchMock);
    document.body.innerHTML = `<div class="bolt-log-viewer"><a id="__bolt-download" href="/raw/42">View raw log</a><div>Virtualized snippet</div></div>`;

    const res = await tryScrapeLogPage();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('AssertionError: expected 1 to equal 2');
  });

  it('rejects HTML responses from raw-log endpoints and falls back to visible log text', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html><body>Please sign in to Azure DevOps</body></html>',
    });
    vi.stubGlobal('fetch', fetchMock);
    document.body.innerHTML = `<div class="bolt-log-viewer"><a id="__bolt-download" href="/raw/42">View raw log</a><div>Visible log failure trace</div></div>`;

    const res = await tryScrapeLogPage();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('Visible log failure trace');
    expect(res!.markdown).not.toContain('Please sign in');
  });

  it('FILE-76-3: ignores fragment-only "#" and non-http(s) hrefs in findRawLogUrl and skips fetching them', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    document.body.innerHTML =
      `<div class="bolt-log-viewer">` +
      `<a id="__bolt-download" href="#">View raw log</a>` +
      `<a aria-label="View raw log" href="javascript:void(0)">Raw log</a>` +
      `<div>Visible failure lines</div>` +
      `</div>`;

    expect(findRawLogUrl()).toBeNull();
    const res = await tryScrapeLogPage();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('Visible failure lines');

    // Skips invalid "#" anchor and still finds a subsequent valid raw-log link
    document.body.innerHTML =
      `<div class="bolt-log-viewer">` +
      `<a id="__bolt-download" href="#top">View raw log</a>` +
      `<a href="/org/proj/_apis/build/builds/99/logs/5">Complete raw</a>` +
      `</div>`;
    expect(findRawLogUrl()).toBe(`${window.location.origin}/org/proj/_apis/build/builds/99/logs/5`);
  });

  it('FILE-76-3: rejects application/xhtml+xml responses from raw-log endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/xhtml+xml' }),
      text: async () => '<html><body>Redirect login page with lots of text</body></html>',
    });
    vi.stubGlobal('fetch', fetchMock);
    document.body.innerHTML =
      `<div class="bolt-log-viewer"><a id="__bolt-download" href="/raw/42">View raw log</a><div>Visible log line</div></div>`;

    const res = await tryScrapeLogPage();
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('Visible log line');
    expect(res!.markdown).not.toContain('Redirect login page');
  });

  it('XC-09-06: matches /_build?buildId=... without trailing slash and URL-encodes buildId', async () => {
    setPathname('/myorg/myproj/_build?buildId=123%2F..%2F999');
    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      fetchedUrls.push(url);
      if (url.includes('/timeline')) {
        return {
          ok: true,
          json: async () => ({
            records: [{ result: 'failed', name: 'Unit Tests', log: { id: 7 } }],
          }),
        };
      }
      return {
        ok: true,
        text: async () => 'FAIL src/app.test.ts\nAssertionError: boom',
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await tryScrapeAdoBuildLogs('Build #123');
    expect(res).not.toBeNull();
    expect(res!.markdown).toContain('## Failed step: Unit Tests');
    expect(res!.markdown).toContain('AssertionError: boom');
    expect(fetchedUrls[0]).toBe(
      `${window.location.origin}/myorg/myproj/_apis/build/builds/123%2F..%2F999/timeline?api-version=6.0`,
    );
    expect(fetchedUrls[1]).toBe(
      `${window.location.origin}/myorg/myproj/_apis/build/builds/123%2F..%2F999/logs/7`,
    );
  });
});
