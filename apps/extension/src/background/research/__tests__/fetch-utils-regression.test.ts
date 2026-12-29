import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setEnsureOffscreen, setRecreateOffscreen } from '../../../lib/offscreen-client';
import { ensureOffscreen, recreateOffscreen } from '../../../lib/pdf-parser';
import { parseHtmlOffscreen } from '../fetch-utils';

function installChromeOffscreenMock(initialHasDoc: boolean) {
  let hasDoc = initialHasDoc;
  const createDocument = vi.fn(async () => {
    hasDoc = true;
  });
  const closeDocument = vi.fn(async () => {
    hasDoc = false;
  });
  const hasDocument = vi.fn(async () => hasDoc);
  const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
    if (!hasDoc) throw new Error('Receiving end does not exist');
    if (msg.action === 'OFFSCREEN_PARSE_HTML') {
      return { ok: true, title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 };
    }
    return { ok: false };
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    offscreen: {
      Reason: { DOM_PARSER: 'DOM_PARSER' },
      hasDocument,
      createDocument,
      closeDocument,
    },
    runtime: {
      sendMessage,
    },
  };

  return {
    createDocument,
    closeDocument,
    hasDocument,
    sendMessage,
    simulateIdleClose: () => { hasDoc = false; },
  };
}

describe('parseHtmlOffscreen offscreen lifecycle (FILE-66-FILE-66-1 & XC-02-XC02-001)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setEnsureOffscreen(ensureOffscreen);
    setRecreateOffscreen(recreateOffscreen);
  });

  it('recreates the offscreen document after idle close instead of using a stale cached promise', async () => {
    const env = installChromeOffscreenMock(false);

    const first = await parseHtmlOffscreen('<html><body>A</body></html>', 'https://example.com/1');
    expect(first).toEqual({ title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 });
    expect(env.createDocument).toHaveBeenCalledTimes(1);

    // Offscreen idle watchdog closes the document behind our back
    env.simulateIdleClose();

    const second = await parseHtmlOffscreen('<html><body>B</body></html>', 'https://example.com/2');
    expect(second).toEqual({ title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 });
    expect(env.createDocument).toHaveBeenCalledTimes(2);
    expect(env.sendMessage).toHaveBeenCalledWith({
      action: 'OFFSCREEN_PARSE_HTML',
      html: '<html><body>B</body></html>',
      url: 'https://example.com/2',
    });
  });

  it('recreates the offscreen document cleanly after recreateOffscreen() closes it', async () => {
    const env = installChromeOffscreenMock(false);

    const first = await parseHtmlOffscreen('<p>stage 1</p>', 'https://example.com/s1');
    expect(first?.markdown).toContain('Parsed body');
    expect(env.createDocument).toHaveBeenCalledTimes(1);

    await recreateOffscreen();
    expect(env.closeDocument).toHaveBeenCalledTimes(1);

    const second = await parseHtmlOffscreen('<p>stage 2</p>', 'https://example.com/s2');
    expect(second?.markdown).toContain('Parsed body');
    expect(env.createDocument).toHaveBeenCalledTimes(2);
  });

  it('serializes through sendToOffscreen custom ensure hook and propagates real failures', async () => {
    const env = installChromeOffscreenMock(true);
    const customEnsure = vi.fn(async () => {});
    setEnsureOffscreen(customEnsure);

    const res = await parseHtmlOffscreen('<p>ok</p>', 'https://example.com/ok');
    expect(res?.title).toBe('Parsed Title');
    expect(customEnsure).toHaveBeenCalledTimes(1);

    env.sendMessage.mockRejectedValueOnce(new Error('Offscreen crashed'));
    await expect(parseHtmlOffscreen('<p>fail</p>', 'https://example.com/fail')).rejects.toThrow('Offscreen crashed');
  });
});
