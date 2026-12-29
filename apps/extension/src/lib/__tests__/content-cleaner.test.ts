import { describe, it, expect } from 'vitest';
import { cleanContent } from '../content-cleaner';

// ─── invisible unicode ───────────────────────────────────────────────────────

describe('cleanContent — invisible unicode', () => {
  it('strips BOM, zero-width spaces, and soft-hyphen', () => {
    const input = '\uFEFFHello\u200B \u200CWorld\u00AD!';
    const result = cleanContent(input);
    expect(result).not.toMatch(/[\uFEFF\u200B\u200C\u00AD]/);
    expect(result).toContain('Hello');
    expect(result).toContain('World');
  });

  it('strips LTR/RTL marks and other invisible chars', () => {
    const input = 'Text\u200E with\u200F marks\u2060 here\u180E.';
    const result = cleanContent(input);
    expect(result).not.toMatch(/[\u200E\u200F\u2060\u180E]/);
    expect(result).toContain('Text');
    expect(result).toContain('with marks here');
  });
});

// ─── cookie / GDPR banner filtering ──────────────────────────────────────────

describe('cleanContent — cookie/GDPR noise patterns (FILE-39-FILE39-07)', () => {
  it('preserves mid-sentence prose mentioning cookie policy or by continuing to use', () => {
    const input = [
      'The browser cookie policy is specified in RFC 6265 and governs SameSite attributes.',
      'Teams can stay compatible by continuing to use the v1 client until June.',
    ].join('\n\n');
    const result = cleanContent(input);
    expect(result).toContain('The browser cookie policy is specified in RFC 6265 and governs SameSite attributes.');
    expect(result).toContain('Teams can stay compatible by continuing to use the v1 client until June.');
  });

  it('removes line-anchored cookie banners including on the final line without trailing newline', () => {
    const input = [
      'Cookie Policy: click below to configure preferences.',
      '',
      'Actual article paragraph that should remain untouched.',
      '',
      'We use cookies to personalize ads and analyze traffic.',
    ].join('\n');
    const result = cleanContent(input);
    expect(result).toBe('Actual article paragraph that should remain untouched.');
  });
});
