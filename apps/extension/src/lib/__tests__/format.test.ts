import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  timeAgo,
  resolveRelativePath,
  stripSourcesFooter,
  stripBareSourcesFooter,
  stripAnySourcesFooter,
} from '../format';

afterEach(() => { vi.useRealTimers(); });

describe('timeAgo', () => {
  it('renders coarse buckets', () => {
    vi.useFakeTimers();
    const now = new Date('2026-07-11T12:00:00Z').getTime();
    vi.setSystemTime(now);
    expect(timeAgo(new Date(now - 30 * 1000).toISOString())).toBe('Just now');
    expect(timeAgo(new Date(now - 5 * 60000).toISOString())).toBe('5m ago');
    expect(timeAgo(new Date(now - 3 * 3600000).toISOString())).toBe('3h ago');
    expect(timeAgo(new Date(now - 2 * 86400000).toISOString())).toBe('2d ago');
  });
});

describe('resolveRelativePath', () => {
  it('resolves ./ and ../ against a base dir', () => {
    expect(resolveRelativePath('notes/sub', './img.png')).toBe('notes/sub/img.png');
    expect(resolveRelativePath('notes/sub', '../img.png')).toBe('notes/img.png');
    expect(resolveRelativePath('notes/sub', '../../assets/x.png')).toBe('assets/x.png');
  });
  it('handles no base dir and URL-decoding', () => {
    expect(resolveRelativePath('', 'a/b.png')).toBe('a/b.png');
    expect(resolveRelativePath('d', 'my%20file.png')).toBe('d/my file.png');
  });
  it('does not decode baseDir and does not throw URIError on literal %', () => {
    expect(resolveRelativePath('100% notes/dir%20literal', 'my%20file.png')).toBe('100% notes/dir%20literal/my file.png');
    expect(resolveRelativePath('100%', 'chart_50%.png')).toBe('100%/chart_50%.png');
    expect(resolveRelativePath('d', 'my%20chart_50%.png')).toBe('d/my chart_50%.png');
  });
});

describe('stripSourcesFooter', () => {
  it('removes the deterministic footer from a saved assistant message', () => {
    const msg = 'Ev rûpel li ser gera "Wild CARLOS" e.\n\n---\n*Sources:* [Learning Kurdish](https://youtube.com/watch?v=x) · [site.com](https://site.com)';
    expect(stripSourcesFooter(msg)).toBe('Ev rûpel li ser gera "Wild CARLOS" e.');
  });
  it('leaves messages without a footer untouched', () => {
    expect(stripSourcesFooter('plain answer')).toBe('plain answer');
    expect(stripSourcesFooter('uses --- \n*Sources:* mid-text\nand more')).toBe('uses --- \n*Sources:* mid-text\nand more');
  });
});

describe('stripBareSourcesFooter', () => {
  it('strips a bare trailing Sources: line without links', () => {
    expect(stripBareSourcesFooter('Hello!\n\nSources: hi')).toBe('Hello!');
    expect(stripBareSourcesFooter('Hello!\n\n---\n*Sources:* local')).toBe('Hello!');
  });
  it('keeps a trailing Sources: line that contains a link', () => {
    const linked = 'Answer.\n\n*Sources:* [Docs](https://example.com)';
    expect(stripBareSourcesFooter(linked)).toBe(linked);
  });
  it('does not truncate multi-paragraph text starting with Source or Sources', () => {
    const multi = 'Overview.\n\nSource code is available in the repo.\n\nSecond paragraph explains details.';
    expect(stripBareSourcesFooter(multi)).toBe(multi);

    const midColon = 'Overview.\n\nSources: see the next section.\n\nMore details follow here.';
    expect(stripBareSourcesFooter(midColon)).toBe(midColon);
  });
});

describe('stripAnySourcesFooter', () => {
  it('strips a trailing Sources: line with or without links', () => {
    expect(stripAnySourcesFooter('Answer.\n\nSources: lushbinary.com · zylos.ai')).toBe('Answer.');
    expect(stripAnySourcesFooter('Answer.\n\n---\n*Sources:* [x](https://x.com)')).toBe('Answer.');
    expect(stripAnySourcesFooter('Answer.\n\n**Sources**: [x](https://x.com)')).toBe('Answer.');
  });
  it('does not delete trailing paragraphs starting with Source without a colon', () => {
    const p1 = 'Here is the setup.\n\nSource maps are enabled in tsconfig.json.';
    expect(stripAnySourcesFooter(p1)).toBe(p1);

    const p2 = 'Comparison:\n\nSourcegraph indexes large repositories quickly.';
    expect(stripAnySourcesFooter(p2)).toBe(p2);

    const p3 = 'Limitations:\n\nSources of error include clock skew and drift.';
    expect(stripAnySourcesFooter(p3)).toBe(p3);
  });
});
