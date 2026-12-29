import { describe, it, expect } from 'vitest';
import {
  normalizeExtractedMarkdown,
  countWords,
  applyCoverageFallback,
  extractTitleFromMarkdown,
  isGenericTitle,
  resolveExtractedTitle,
} from '../html-extract';

describe('html-extract', () => {
  it('normalizes excessive newlines and demotes runaway headings', () => {
    const longHeading = '# ' + 'A very long paragraph wrapped inside a heading tag '.repeat(6);
    const input = `${longHeading}\n\n\n\n\nBody paragraph.`;
    const out = normalizeExtractedMarkdown(input);
    expect(out).not.toMatch(/\n{4,}/);
    expect(out.startsWith('# ')).toBe(false);
    expect(out).toContain('Body paragraph.');
  });

  it('counts words accurately ignoring empty whitespace', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   \n\t  ')).toBe(0);
    expect(countWords('one  two\nthree')).toBe(3);
  });

  it('falls back to full body when coverage is low on a substantial page', () => {
    const pageText = 'Real article content with technical details. '.repeat(200);
    const thinMd = 'Short intro.';
    const fullBody = ('# Full Article\n\n' + 'Detailed paragraph text. '.repeat(80)).trim();
    const out = applyCoverageFallback(thinMd, pageText, () => fullBody);
    expect(out).toBe(fullBody);
  });

  it('keeps extracted markdown when coverage is sufficient', () => {
    const pageText = 'Short page text.';
    const md = 'Short page text.';
    let called = false;
    const out = applyCoverageFallback(md, pageText, () => {
      called = true;
      return 'Should not use this';
    });
    expect(out).toBe(md);
    expect(called).toBe(false);
  });

  it('identifies generic app titles and rescues heading titles from markdown', () => {
    expect(isGenericTitle('Google Gemini')).toBe(true);
    expect(isGenericTitle('\u200EGoogle Gemini')).toBe(true);
    expect(isGenericTitle('ChatGPT')).toBe(true);
    expect(isGenericTitle('Deep Learning Foundations')).toBe(false);

    expect(extractTitleFromMarkdown('# Overview\n\n## Designing MV3 Extensions\n\nBody', 'Google Gemini')).toBe(
      'Designing MV3 Extensions',
    );
    expect(resolveExtractedTitle('Google Gemini', '# Distributed Consensus Notes\n\nDetails...', 'https://example.com/a')).toBe(
      'Distributed Consensus Notes',
    );
  });

  it('falls back to deterministic funny title when title and markdown are unusable', () => {
    const t1 = resolveExtractedTitle('Untitled', '', 'https://example.com/mystery');
    const t2 = resolveExtractedTitle('', '', 'https://example.com/mystery');
    expect(t1).toBe(t2);
    expect(t1.length).toBeGreaterThan(2);
    expect(isGenericTitle(t1)).toBe(false);
  });

  it('does not treat legitimate titles starting with ChatGPT, Claude, or Perplexity as generic', () => {
    expect(isGenericTitle('ChatGPT - New Chat')).toBe(true);
    expect(isGenericTitle('Claude')).toBe(true);
    expect(isGenericTitle('Claude AI')).toBe(true);
    expect(isGenericTitle('Claude - Assistant')).toBe(true);
    expect(isGenericTitle('Perplexity')).toBe(true);
    expect(isGenericTitle('Perplexity AI')).toBe(true);

    expect(isGenericTitle('Claude Shannon and Information Theory')).toBe(false);
    expect(isGenericTitle('Perplexity in Language Models')).toBe(false);
    expect(isGenericTitle('ChatGPT vs Local Models: Latency Benchmarks')).toBe(false);

    expect(resolveExtractedTitle('Claude Shannon and Information Theory', '', 'https://example.com/shannon')).toBe(
      'Claude Shannon and Information Theory',
    );
    expect(resolveExtractedTitle('Perplexity in Language Models', '', 'https://example.com/ppl')).toBe(
      'Perplexity in Language Models',
    );
  });
});
