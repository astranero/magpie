import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumePendingAskPrompt,
  formatAskSelectionPrompt,
  isFreshPendingPrompt,
  storePendingAskPrompt,
} from '../ask-selection';

const origChrome = (globalThis as Record<string, unknown>).chrome;

afterEach(() => {
  (globalThis as Record<string, unknown>).chrome = origChrome;
  vi.restoreAllMocks();
});

describe('ask-selection helpers', () => {
  it('formats a clean quoted prompt with page attribution and bounds extreme selections', () => {
    const prompt = formatAskSelectionPrompt(
      'Solid-state sulfide electrolytes reach 12.4 mS/cm.\nSecond line.',
      'Nature Energy — 2026 Review'
    );
    expect(prompt).toContain('> Solid-state sulfide electrolytes reach 12.4 mS/cm.');
    expect(prompt).toContain('> Second line.');
    expect(prompt).toContain('Nature Energy — 2026 Review');

    const longText = 'word '.repeat(500);
    const truncated = formatAskSelectionPrompt(longText, 'Huge Page');
    expect(truncated.length).toBeLessThan(1500);
    expect(truncated).toContain('…');
  });

  it('returns empty string for blank selections and validates pending prompt freshness', () => {
    expect(formatAskSelectionPrompt('   ', 'Any')).toBe('');
    const now = 1_700_000_000_000;
    expect(isFreshPendingPrompt({ text: 'hello', createdAt: now - 5_000 }, now)).toBe(true);
    expect(isFreshPendingPrompt({ text: 'hello', createdAt: now - 60_000 }, now)).toBe(false);
    expect(isFreshPendingPrompt({ text: '   ', createdAt: now }, now)).toBe(false);
    expect(isFreshPendingPrompt(null, now)).toBe(false);
  });

  it('scopes pending ask prompts by tabId so another tab cannot steal or delete them', async () => {
    const store = new Map<string, unknown>();
    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        session: {
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.entries(obj).forEach(([k, v]) => store.set(k, v));
          }),
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            keys.forEach((k) => { if (store.has(k)) out[k] = store.get(k); });
            return out;
          }),
          remove: vi.fn(async (keys: string[]) => {
            keys.forEach((k) => store.delete(k));
          }),
        },
      },
    };

    await storePendingAskPrompt('> Selected quote', 42);
    // Different tab (7) must NOT consume or delete tab 42's pending prompt
    expect(await consumePendingAskPrompt(7)).toBeNull();
    // Target tab (42) consumes and clears it
    expect(await consumePendingAskPrompt(42)).toBe('> Selected quote');
    // Second read returns null
    expect(await consumePendingAskPrompt(42)).toBeNull();
  });
});
