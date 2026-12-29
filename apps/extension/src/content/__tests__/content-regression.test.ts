// @vitest-environment jsdom
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from 'vitest';
import { getSafeFavicon, isPrivateOrLoopbackHost, sanitizeFaviconUrl } from '../content-favicon';

type MessageListener = (
  request: Record<string, unknown>,
  sender: unknown,
  sendResponse: (res: unknown) => void
) => boolean;

const listeners: MessageListener[] = [];
const mockSendMessage = vi.fn().mockResolvedValue(undefined);

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: {
        addListener: (fn: MessageListener) => {
          listeners.push(fn);
        },
      },
      sendMessage: (...args: unknown[]) => mockSendMessage(...args),
    },
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  await import('../content');
});

function dispatchContentMessage(request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    for (const listener of listeners) {
      let responded = false;
      const keepOpen = listener(request, {}, (res) => {
        responded = true;
        resolve(res);
      });
      if (keepOpen || responded) return;
    }
    resolve(undefined);
  });
}

describe('content-favicon validation', () => {
  it('allows same-origin http(s) and public cross-origin https favicons', () => {
    expect(sanitizeFaviconUrl('/assets/icon.png', 'https://example.com/page')).toBe(
      'https://example.com/assets/icon.png'
    );
    expect(sanitizeFaviconUrl('https://cdn.example.net/favicon.ico', 'https://example.com/page')).toBe(
      'https://cdn.example.net/favicon.ico'
    );
    expect(sanitizeFaviconUrl('http://localhost:3000/favicon.png', 'http://localhost:3000/docs')).toBe(
      'http://localhost:3000/favicon.png'
    );
  });

  it('blocks SVG data URIs, extension schemes, credentials, and cross-origin loopback/private IPs', () => {
    const pageUrl = 'https://public.example.com/article';
    const unsafe = [
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      'javascript:alert(1)',
      'chrome-extension://abcdefghijklmnop/icon.png',
      'chrome://favicon/https://example.com',
      'file:///etc/passwd',
      'blob:https://public.example.com/uuid',
      'http://127.0.0.1:8080/internal.png',
      'http://localhost:3000/secret',
      'http://[::1]:8080/secret',
      'http://[::ffff:127.0.0.1]/secret',
      'http://192.168.1.1/router.ico',
      'http://10.0.0.5/icon.ico',
      'http://169.254.169.254/latest/meta-data/',
      'https://user:pass@cdn.example.com/icon.png',
    ];
    for (const candidate of unsafe) {
      expect(sanitizeFaviconUrl(candidate, pageUrl), `should reject ${candidate}`).toBe('');
    }
    expect(isPrivateOrLoopbackHost('172.16.0.1')).toBe(true);
    expect(isPrivateOrLoopbackHost('172.32.0.1')).toBe(false);
  });

  it('skips unsafe <link rel="icon"> tags and falls back safely', () => {
    document.head.innerHTML =
      '<link rel="icon" href="data:image/svg+xml,<svg/>">' +
      '<link rel="shortcut icon" href="http://127.0.0.1:9999/probe">';
    expect(getSafeFavicon(document, 'https://example.com/post')).toBe('https://example.com/favicon.ico');

    document.head.innerHTML =
      '<link rel="icon" href="data:image/svg+xml,<svg/>">' +
      '<link rel="apple-touch-icon" href="https://cdn.example.com/apple-icon.png">';
    expect(getSafeFavicon(document, 'https://example.com/post')).toBe('https://cdn.example.com/apple-icon.png');

    document.head.innerHTML = '<link rel="icon" href="chrome-extension://abc/x.png">';
    expect(getSafeFavicon(document, 'file:///tmp/local.html')).toBe('');
  });
});

describe('content.ts scrapeStandardPage & toast regressions', () => {
  const originalBodyDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'body');

  beforeEach(() => {
    window.history.replaceState({}, '', '/listing/bike-123');
    document.title = 'Test Page';
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    if (originalBodyDescriptor) {
      Object.defineProperty(document, 'body', originalBodyDescriptor);
    } else {
      delete (document as unknown as Record<string, unknown>).body;
    }
    if (document.body) {
      delete (document.body as unknown as Record<string, unknown>).innerText;
    }
    document.getElementById('magpie-toast-container')?.remove();
  });

  it('uses sanitized fallback HTML (no script/style/sr-only leaks) when Readability returns null', async () => {
    document.head.innerHTML = '<link rel="icon" href="data:image/svg+xml,<svg/>">';
    document.body.innerHTML =
      '<script>window.__SECRET_SCRIPT_PAYLOAD__ = "DO_NOT_LEAK";</script>' +
      '<style>.hidden-css-rule { color: magenta; }</style>' +
      '<noscript>ENABLE_JS_NOSCRIPT_LEAK</noscript>' +
      '<span class="sr-only">SR_ONLY_LEAK</span>' +
      '<span class="cdk-visually-hidden">CDK_HIDDEN_LEAK</span>' +
      '<p>Short visible text.</p>';

    const res = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
    expect(res.markdown).toContain('Short visible text.');
    expect(res.markdown).not.toContain('DO_NOT_LEAK');
    expect(res.markdown).not.toContain('hidden-css-rule');
    expect(res.markdown).not.toContain('ENABLE_JS_NOSCRIPT_LEAK');
    expect(res.markdown).not.toContain('SR_ONLY_LEAK');
    expect(res.markdown).not.toContain('CDK_HIDDEN_LEAK');
    expect(res.favicon).toBe(`${window.location.origin}/favicon.ico`);
  });

  it('uses sanitized fallback HTML during applyCoverageFallback without leaking script/style/sr-only', async () => {
    const fillerBlocks = Array.from(
      { length: 60 },
      (_, i) => `<div class="card"><span>Listing item ${i} with key technical metric value ${i * 17} units and availability status.</span></div>`
    ).join('\n');
    document.body.innerHTML =
      '<article><h1>Brief Intro</h1><p>Readability keeps only this short intro paragraph with some sentences. Here is a second sentence so Readability succeeds.</p></article>' +
      '<script>const SECRET_COVERAGE_SCRIPT = "LEAK_IN_COVERAGE";</script>' +
      '<style>.coverage-leak-css { display: none; }</style>' +
      '<span class="sr-only">SR_COVERAGE_LEAK</span>' +
      `<section class="grid">${fillerBlocks}</section>`;

    Object.defineProperty(document.body, 'innerText', {
      value: document.body.textContent || '',
      configurable: true,
    });

    const res = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
    expect(res.markdown).toContain('Listing item 59');
    expect(res.markdown).not.toContain('LEAK_IN_COVERAGE');
    expect(res.markdown).not.toContain('coverage-leak-css');
    expect(res.markdown).not.toContain('SR_COVERAGE_LEAK');
  });

  it('salvages spec grids from an unmutated pre-Readability clone', async () => {
    const prose =
      'This well-maintained touring motorcycle has been stored indoors every winter, serviced on schedule by an authorized dealer, and comes with full service receipts, panniers, and heated grips ready for long distance travel across Europe. ' +
      'Both tires were replaced last autumn and the chain and sprockets have plenty of life left for the upcoming riding season.';
    document.body.innerHTML = `
      <main>
        <article>
          <h1>Touring Motorcycle 2021</h1>
          <p>${prose}</p>
          <p>${prose}</p>
        </article>
        <div class="sidebar-specs">
          <div class="spec-row"><div>Year</div><div>2021</div></div>
          <div class="spec-row"><div>Mileage</div><div>18 400 km</div></div>
          <div class="spec-row"><div>Engine</div><div>890 cc</div></div>
          <div class="spec-row"><div>Price</div><div>11 900 EUR</div></div>
        </div>
      </main>`;

    const res = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
    expect(res.markdown).toContain('## Details');
    expect(res.markdown).toContain('| Mileage | 18 400 km |');
    expect(res.markdown).toContain('| Engine | 890 cc |');
    expect(res.markdown).toContain('| Price | 11 900 EUR |');
  });

  it('does not throw during SCRAPE_PAGE or SHOW_ONPAGE_TOAST when document.body is null', async () => {
    Object.defineProperty(document, 'body', {
      value: null,
      configurable: true,
    });

    const scrapeRes = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
    expect(scrapeRes).toBeDefined();
    expect(typeof scrapeRes.markdown).toBe('string');

    const toastRes = await dispatchContentMessage({
      action: 'SHOW_ONPAGE_TOAST',
      message: 'Saved cleanly',
      isError: false,
    });
    expect(toastRes).toEqual({ success: true });
    expect(document.documentElement.querySelector('#magpie-toast-container')).not.toBeNull();
  });

  it('FILE-35-03: ignores about:blank embed src on Chrome built-in PDF viewer and falls back to location.href', async () => {
    const origContentType = Object.getOwnPropertyDescriptor(Document.prototype, 'contentType');
    Object.defineProperty(document, 'contentType', {
      value: 'application/pdf',
      configurable: true,
    });
    try {
      window.history.replaceState({}, '', '/papers/download?id=42');
      document.body.innerHTML = '<embed type="application/pdf" src="about:blank">';

      const res = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
      expect(res.pdfUrl).toBe(window.location.href);
      expect(res.pdfUrl).not.toBe('about:blank');

      // Valid external PDF embed URL is still returned when present
      document.body.innerHTML =
        '<embed type="application/pdf" src="about:blank">' +
        '<embed type="application/pdf" src="https://cdn.example.org/files/paper-42.pdf">';
      const resExternal = await dispatchContentMessage({ action: 'SCRAPE_PAGE' });
      expect(resExternal.pdfUrl).toBe('https://cdn.example.org/files/paper-42.pdf');
    } finally {
      if (origContentType) {
        Object.defineProperty(document, 'contentType', origContentType);
      } else {
        Object.defineProperty(document, 'contentType', { value: 'text/html', configurable: true });
      }
    }
  });

  it('FILE-35-04: ignores hotkeys inside open Shadow DOM inputs and survives invalidated extension context', () => {
    mockSendMessage.mockClear();
    mockSendMessage.mockResolvedValue(undefined);

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadow.appendChild(shadowInput);
    document.body.appendChild(host);
    shadowInput.focus();

    const shadowEvt = new KeyboardEvent('keydown', {
      code: 'KeyM',
      altKey: true,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    shadowInput.dispatchEvent(shadowEvt);
    expect(shadowEvt.defaultPrevented).toBe(false);
    expect(mockSendMessage).not.toHaveBeenCalled();

    host.remove();

    // Outside inputs: synchronous throw from invalidated chrome.runtime.sendMessage must not crash
    mockSendMessage.mockImplementationOnce(() => {
      throw new Error('Extension context invalidated.');
    });
    const globalEvt = new KeyboardEvent('keydown', {
      code: 'KeyC',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(() => window.dispatchEvent(globalEvt)).not.toThrow();
    expect(globalEvt.defaultPrevented).toBe(true);
    expect(mockSendMessage).toHaveBeenCalledWith({ action: 'capture_current_page_via_hotkey' });
  });
});
