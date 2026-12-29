// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  VESPER_DRAWER_HOST_ID,
  toggleVesperDrawer,
  closeVesperDrawer,
  isVesperDrawerOpen,
} from '../vesper-drawer';

const origChrome = (globalThis as { chrome?: unknown }).chrome;

describe('vesper-drawer (Safari / fallback Shadow DOM side drawer)', () => {
  beforeEach(() => {
    document.documentElement.innerHTML = '<head></head><body><main>Page</main></body>';
    (globalThis as any).chrome = {
      runtime: {
        getURL: (p: string) => `safari-web-extension://vesper-uuid/${p}`,
      },
    };
  });

  afterEach(() => {
    closeVesperDrawer();
    (globalThis as { chrome?: unknown }).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('opens an isolated Shadow DOM drawer with sidepanel.html iframe and toggles closed cleanly', () => {
    expect(isVesperDrawerOpen()).toBe(false);

    expect(toggleVesperDrawer()).toBe(true);
    expect(isVesperDrawerOpen()).toBe(true);

    const host = document.getElementById(VESPER_DRAWER_HOST_ID);
    expect(host).not.toBeNull();
    const iframe = host?.shadowRoot?.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('safari-web-extension://vesper-uuid/sidepanel.html');

    expect(toggleVesperDrawer()).toBe(false);
    expect(isVesperDrawerOpen()).toBe(false);
    expect(document.getElementById(VESPER_DRAWER_HOST_ID)).toBeNull();
  });

  it('closes on VESPER_CLOSE_DRAWER postMessage only from the extension origin', () => {
    toggleVesperDrawer();
    expect(isVesperDrawerOpen()).toBe(true);

    // Untrusted web origin must NOT close the drawer
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://evil.example.com',
        data: { type: 'VESPER_CLOSE_DRAWER' },
      })
    );
    expect(isVesperDrawerOpen()).toBe(true);

    // Trusted extension origin closes the drawer
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'safari-web-extension://vesper-uuid',
        data: { type: 'VESPER_CLOSE_DRAWER' },
      })
    );
    expect(isVesperDrawerOpen()).toBe(false);
  });

  it('closes on Escape key when open', () => {
    toggleVesperDrawer();
    expect(isVesperDrawerOpen()).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(isVesperDrawerOpen()).toBe(false);
  });
});
