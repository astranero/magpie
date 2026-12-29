import { describe, expect, it } from 'vitest';
import { formatAskSelectionPrompt, isFreshPendingPrompt } from '../ask-selection';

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
});
