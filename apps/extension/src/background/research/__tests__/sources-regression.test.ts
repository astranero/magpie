import { describe, it, expect } from 'vitest';
import {
  BLOCKED_DOMAINS,
  HIGH_QUALITY_DOMAINS,
  buildSourcesDocMarkdown,
  canonicalSourceKey,
  dedupeSourceRecords,
  linkifyReportCitations,
  sourceTier,
} from '../sources';
import type { SourceRecord } from '../types';
import { extractSearchUrls } from '../fetch-utils';

describe('BLOCKED_DOMAINS host boundary anchoring (FILE-36-FILE-36-01)', () => {
  it('does not block legitimate *x.com domains', () => {
    const legitimate = [
      'https://dropbox.com/paper/guide',
      'https://www.dropbox.com/doc/123',
      'https://netflix.com/title/80057281',
      'https://www.netflix.com/techblog',
      'https://linux.com/topic/kernel',
      'https://www.vox.com/technology/article',
      'https://box.com/enterprise',
      'https://convex.com/docs',
      'https://vertex.com/research',
      'https://www.fedex.com/en-us/shipping.html',
      'https://www.webex.com/security.html',
    ];
    for (const url of legitimate) {
      expect(BLOCKED_DOMAINS.test(url), url).toBe(false);
    }
  });

  it('does not block URLs that mention blocked domains only in path, query, or prefix', () => {
    const allowed = [
      'https://example.com/analysis/x.com-outage',
      'https://example.org/search?ref=youtube.com',
      'https://x.com.research-mirror.org/report',
      'https://www.reddit.com/about',
    ];
    for (const url of allowed) {
      expect(BLOCKED_DOMAINS.test(url), url).toBe(false);
    }
  });

  it('blocks x.com and other blocked hosts (root, subdomains, ports, query, case-insensitive)', () => {
    const blocked = [
      'https://x.com/user/status/123',
      'https://www.x.com/user',
      'https://mobile.x.com/home',
      'http://x.com',
      'HTTPS://X.COM/post?id=1',
      'https://x.com:443/user',
      'https://twitter.com/user',
      'https://www.youtube.com/watch?v=abc',
      'https://m.youtube.com/watch?v=abc',
      'https://www.google.com/search?q=test',
      'https://www.reddit.com/r/programming/comments/abc',
      'https://old.reddit.com/r/MachineLearning',
      'https://duckduckgo.com/?q=test',
      'https://www.facebook.com/page',
      'https://www.instagram.com/p/123',
      'https://www.tiktok.com/@user',
      'https://www.pinterest.com/pin/1',
      'https://www.quora.com/What-is-X',
    ];
    for (const url of blocked) {
      expect(BLOCKED_DOMAINS.test(url), url).toBe(true);
    }
  });

  it('keeps dropbox.com / netflix.com / linux.com while dropping x.com in extractSearchUrls', () => {
    const html = [
      'uddg=https%3A%2F%2Fwww.dropbox.com%2Ftech-report',
      'uddg=https%3A%2F%2Flinux.com%2Fnews%2Fkernel',
      'uddg=https%3A%2F%2Fnetflix.com%2Fengineering',
      'uddg=https%3A%2F%2Fx.com%2Fsomeuser%2Fstatus%2F1',
      'uddg=https%3A%2F%2Fmobile.x.com%2Fsomeuser',
    ].join(' ');
    const urls = extractSearchUrls(html);
    expect(urls.has('https://www.dropbox.com/tech-report')).toBe(true);
    expect(urls.has('https://linux.com/news/kernel')).toBe(true);
    expect(urls.has('https://netflix.com/engineering')).toBe(true);
    expect(urls.has('https://x.com/someuser/status/1')).toBe(false);
    expect(urls.has('https://mobile.x.com/someuser')).toBe(false);
  });
});

describe('HIGH_QUALITY_DOMAINS .edu and .gov boundary matching (FILE-36-FILE-36-02)', () => {
  it('matches .edu and .gov URLs with paths, trailing slashes, queries, and uppercase', () => {
    const highQuality = [
      'https://cs.berkeley.edu/paper.html',
      'https://www.cmu.edu/',
      'https://www.cmu.edu',
      'https://www.cmu.edu:443/research?id=1',
      'HTTPS://CS.CORNELL.EDU/reports/2026',
      'https://www.nasa.gov/mission',
      'https://www.nist.gov/publications/sp-800',
      'https://www.gov.uk/guidance/ai',
      'https://gov.uk/guidance/ai',
    ];
    for (const url of highQuality) {
      expect(HIGH_QUALITY_DOMAINS.test(url), url).toBe(true);
      expect(sourceTier(url), url).toBe('high');
    }
  });

  it('does not falsely match non-.edu / non-.gov domains containing edu or gov substrings', () => {
    const standard = [
      'https://education.com/article',
      'https://my-edu-site.io/blog',
      'https://govtech.com/news/2026',
      'https://example.com/scheduled-update',
    ];
    for (const url of standard) {
      expect(HIGH_QUALITY_DOMAINS.test(url), url).toBe(false);
      expect(sourceTier(url), url).toBe('standard');
    }
  });
});

describe('canonicalSourceKey preserves identifying query params while stripping tracking params (FILE-36-FILE-36-03)', () => {
  it('keeps distinct query-identified sources separate across canonicalSourceKey, dedupe, and linkify', () => {
    expect(canonicalSourceKey('https://openreview.net/forum?id=abc'))
      .not.toBe(canonicalSourceKey('https://openreview.net/forum?id=def'));
    expect(canonicalSourceKey('https://news.ycombinator.com/item?id=1'))
      .not.toBe(canonicalSourceKey('https://news.ycombinator.com/item?id=2'));
    expect(canonicalSourceKey('https://en.wikipedia.org/w/index.php?title=A'))
      .not.toBe(canonicalSourceKey('https://en.wikipedia.org/w/index.php?title=B'));

    const records: SourceRecord[] = [
      { docId: 'aaaa11-doc', url: 'https://openreview.net/forum?id=abc', title: 'Paper A', label: 'ACADEMIC', tier: 'high' },
      { docId: 'bbbb22-doc', url: 'https://openreview.net/forum?id=def', title: 'Paper B', label: 'ACADEMIC', tier: 'high' },
    ];
    expect(dedupeSourceRecords(records)).toHaveLength(2);

    const linked = linkifyReportCitations('Compare [daaaa11.s0.p1] with [dbbbb22.s0.p1].', records);
    expect(linked.text).toBe('Compare [[1](#cite:daaaa11.s0.p1)] with [[2](#cite:dbbbb22.s0.p1)].');
    expect(linked.cited).toHaveLength(2);
  });

  it('strips tracking parameters and normalizes remaining query param ordering', () => {
    expect(canonicalSourceKey('https://example.com/item?b=2&utm_source=twitter&a=1&fbclid=xyz'))
      .toBe(canonicalSourceKey('https://example.com/item?a=1&b=2&gclid=999'));
    expect(canonicalSourceKey('https://example.com/a?utm=x#frag'))
      .toBe(canonicalSourceKey('https://example.com/a'));
  });
});

describe('linkifyReportCitations grouped citation normalization (XC-07-XC07-007)', () => {
  it('normalizes grouped citations [a, b] outside code blocks and linkifies each anchor', () => {
    const records: SourceRecord[] = [
      { docId: '9b96b9AA', url: 'https://ex.com/a', title: 'A', label: 'WEB', tier: 'standard' },
      { docId: '412359BB', url: 'https://ex.com/b', title: 'B', label: 'WEB', tier: 'standard' },
    ];
    const input = 'Corroborated [d9b96b9.s1.p6, d412359.s2.p1]. Code `[d9b96b9.s1.p6, d412359.s2.p1]` stays literal.';
    const { text, cited } = linkifyReportCitations(input, records);
    expect(text).toBe(
      'Corroborated [[1](#cite:d9b96b9.s1.p6)][[2](#cite:d412359.s2.p1)]. Code `[d9b96b9.s1.p6, d412359.s2.p1]` stays literal.'
    );
    expect(cited.map(r => r.title)).toEqual(['A', 'B']);
  });
});

describe('linkifyReportCitations skips code blocks and inline code (FILE-21-FILE-21-002)', () => {
  it('leaves single anchors inside inline code and backtick/tilde fences untouched without shifting cited order', () => {
    const records: SourceRecord[] = [
      { docId: '9b96b9AA', url: 'https://ex.com/a', title: 'A', label: 'WEB', tier: 'standard' },
      { docId: '412359BB', url: 'https://ex.com/b', title: 'B', label: 'WEB', tier: 'standard' },
    ];
    const input = [
      'Inline `[d9b96b9.s1.p6]` and double ``[d9b96b9.s1.p6]``.',
      '```ts',
      'const anchor = "[d9b96b9.s1.p6]";',
      '```',
      '~~~',
      '[d9b96b9.s1.p6]',
      '~~~',
      'First prose [d412359.s2.p1], then [d9b96b9.s1.p6].',
    ].join('\n');

    const { text, cited } = linkifyReportCitations(input, records);
    expect(text).toContain('Inline `[d9b96b9.s1.p6]` and double ``[d9b96b9.s1.p6]``.');
    expect(text).toContain('```ts\nconst anchor = "[d9b96b9.s1.p6]";\n```');
    expect(text).toContain('~~~\n[d9b96b9.s1.p6]\n~~~');
    expect(text).toContain('First prose [[1](#cite:d412359.s2.p1)], then [[2](#cite:d9b96b9.s1.p6)].');
    expect(cited.map(r => r.title)).toEqual(['B', 'A']);
  });

  it('produces empty cited list when anchors appear only inside code', () => {
    const records: SourceRecord[] = [
      { docId: '9b96b9AA', url: 'https://ex.com/a', title: 'A', label: 'WEB', tier: 'standard' },
    ];
    const input = 'Example `[d9b96b9.s1.p6]` and:\n```\n[d9b96b9.s1.p6]\n```';
    const { text, cited } = linkifyReportCitations(input, records);
    expect(text).toBe(input);
    expect(cited).toEqual([]);
  });
});

describe('buildSourcesDocMarkdown pipe escaping (FILE-36-FILE-36-04)', () => {
  it('escapes pipes in source titles so Markdown table rows keep exactly 3 columns', () => {
    const records: SourceRecord[] = [
      {
        docId: 'doc-pipe',
        url: 'https://docs.example.com/auth',
        title: 'Auth Guide | Security | Docs',
        label: 'WEB',
        tier: 'high',
      },
    ];
    const md = buildSourcesDocMarkdown('auth', records);
    const dataRow = md.split('\n').find(line => line.includes('docs.example.com/auth'))!;
    expect(dataRow).toBeDefined();
    expect(dataRow).toContain('[Auth Guide \\| Security \\| Docs](https://docs.example.com/auth)');
    // Splitting on unescaped pipes yields leading empty + 3 columns + trailing empty = 5 parts
    const unescapedPipes = dataRow.match(/(?<!\\)\|/g) ?? [];
    expect(unescapedPipes).toHaveLength(4);
  });
});
