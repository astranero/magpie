import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isHttpUrl,
  openUrlInActiveTab,
  shouldCloseSidepanelForMessage,
} from '../usePanelLifecycle';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const originalChrome = globalThis.chrome;
const originalWindow = globalThis.window;

afterEach(() => {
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
  vi.restoreAllMocks();
});

describe('shouldCloseSidepanelForMessage (XC-02-XC02-003)', () => {
  it('allows close_sidepanel from the extension service worker', () => {
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, { id: EXT_ID }, EXT_ID)
    ).toBe(true);
  });

  it('allows close_sidepanel from an extension-origin tab', () => {
    const extTab = { id: EXT_ID, tab: { id: 3 }, url: `chrome-extension://${EXT_ID}/sidepanel.html` };
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, extTab, EXT_ID)
    ).toBe(true);
  });

  it('rejects close_sidepanel from web-page content scripts', () => {
    const contentScript = { id: EXT_ID, tab: { id: 9 }, url: 'https://evil.example/page' };
    expect(
      shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, contentScript, EXT_ID)
    ).toBe(false);
  });

  it('rejects foreign extensions, missing sender, or unrelated actions', () => {
    const foreign = { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' };
    expect(shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, foreign, EXT_ID)).toBe(false);
    expect(shouldCloseSidepanelForMessage({ action: 'close_sidepanel' }, undefined, EXT_ID)).toBe(false);
    expect(shouldCloseSidepanelForMessage({ action: 'other' }, { id: EXT_ID }, EXT_ID)).toBe(false);
  });
});

describe('isHttpUrl and openUrlInActiveTab (FILE-75-03)', () => {
  it('accepts only http and https URLs', () => {
    expect(isHttpUrl('https://example.com/docs?q=1')).toBe(true);
    expect(isHttpUrl('http://localhost:3000/test')).toBe(true);
    expect(isHttpUrl('  https://example.com/trimmed  ')).toBe(true);

    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('chrome://settings')).toBe(false);
    expect(isHttpUrl('chrome-extension://abc/sidepanel.html')).toBe(false);
    expect(isHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isHttpUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isHttpUrl('about:blank')).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
    expect(isHttpUrl(undefined)).toBe(false);
  });

  it('blocks non-http(s) URLs from reaching chrome.tabs.update or window.open', () => {
    const update = vi.fn();
    const query = vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 7 }]));
    const open = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { tabs: { query, update } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { open },
    });

    for (const bad of ['javascript:alert(1)', 'chrome://extensions', 'file:///etc/passwd', 'data:text/html,hi']) {
      openUrlInActiveTab(bad);
    }
    expect(query).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('navigates active tab for valid https URL and falls back to window.open with noopener', () => {
    const update = vi.fn();
    const query = vi.fn((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([{ id: 12 }]));
    const open = vi.fn();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: { tabs: { query, update } },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { open },
    });

    openUrlInActiveTab(' https://example.com/article ');
    expect(update).toHaveBeenCalledWith(12, { url: 'https://example.com/article' });
    expect(open).not.toHaveBeenCalled();

    query.mockImplementationOnce((_q: unknown, cb: (tabs: Array<{ id?: number }>) => void) => cb([]));
    openUrlInActiveTab('http://example.org');
    expect(open).toHaveBeenCalledWith('http://example.org', '_blank', 'noopener,noreferrer');
  });
});
