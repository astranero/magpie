import { describe, it, expect } from 'vitest';
import {
  extractAnchorOrder,
  linkifyDocumentAnchors,
  locateChunkInBody,
  matchWhitespaceFlexible,
  safeHostname,
  safeHttpUrl,
  snapHighlightBounds,
} from '../documentHighlight';

describe('safeHttpUrl and safeHostname', () => {
  it('accepts valid http and https URLs', () => {
    expect(safeHttpUrl('https://example.com/article?q=1#top')).toBe('https://example.com/article?q=1#top');
    expect(safeHttpUrl('http://localhost:8080/docs')).toBe('http://localhost:8080/docs');
    expect(safeHttpUrl('  HTTPS://Sub.Example.ORG/path  ')).toBe('https://sub.example.org/path');
    expect(safeHostname('https://sub.example.org/path')).toBe('sub.example.org');
  });

  it('rejects non-HTTP(S) schemes even when they carry an authority/hostname', () => {
    const unsafe = [
      'javascript:alert(1)',
      'javascript://x/%0aalert(1)',
      'data:text/html,<script>alert(1)</script>',
      'data://text/html,<svg onload=alert(1)>',
      'chrome://extensions',
      'chrome-extension://abcdef/sidepanel.html',
      'file:///etc/passwd',
      'file://localhost/etc/passwd',
      'vbscript:msgbox(1)',
      'mailto:user@example.com',
      'blob:https://example.com/uuid',
      '/relative/path',
      '#anchor',
      'http:example.com',
      'https://',
      '',
      '   ',
    ];
    for (const url of unsafe) {
      expect(safeHttpUrl(url), `safeHttpUrl(${url})`).toBeNull();
      expect(safeHostname(url), `safeHostname(${url})`).toBeNull();
    }
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl(undefined)).toBeNull();
  });
});

describe('matchWhitespaceFlexible and locateChunkInBody (CWE-1333 ReDoS-free)', () => {
  it('matches tokens across differing whitespace runs without dynamic RegExp', () => {
    const fullText = 'Intro\n\nFirst\t  second\n\nthird\u00A0fourth end.';
    const match = matchWhitespaceFlexible(fullText, 'First second   third fourth');
    expect(match).not.toBeNull();
    expect(fullText.slice(match!.index, match!.index + match!.length)).toBe(
      'First\t  second\n\nthird\u00A0fourth',
    );
  });

  it('treats regex metacharacters as plain literals', () => {
    const fullText = 'Cost is $100.00 (est.) [a+b]* ^foo$ \\bar {1,3} | ok';
    const probe = '$100.00   (est.)\n[a+b]* ^foo$ \\bar {1,3} | ok';
    const hit = locateChunkInBody(fullText, probe);
    expect(hit).not.toBeNull();
    expect(hit!.charStart).toBe(fullText.indexOf('$100.00'));
    expect(hit!.charEnd).toBe(fullText.length);
  });

  it('does not treat metacharacters as wildcards', () => {
    const fullText = 'Cost is $100X00 (est.)';
    expect(matchWhitespaceFlexible(fullText, '$100.00 (est.)')).toBeNull();
  });

  it('handles leading and trailing whitespace accurately', () => {
    const fullText = 'foo   foo\tbar   baz';
    const hit = matchWhitespaceFlexible(fullText, '  foo bar ');
    expect(hit).not.toBeNull();
    expect(fullText.slice(hit!.index, hit!.index + hit!.length)).toBe('   foo\tbar   ');
  });

  it('handles whitespace-only probes and empty probes safely', () => {
    expect(matchWhitespaceFlexible('abc   def', '  ')).toEqual({ index: 3, length: 3 });
    expect(matchWhitespaceFlexible('abcdef', '  ')).toBeNull();
    expect(matchWhitespaceFlexible('abcdef', '')).toBeNull();
  });

  it('locates chunk via cleaned fallback when body contains boilerplate whitespace', () => {
    const fullText = 'Header\n\n\n\nImportant   finding   about\n\nquantum   optics.\n\nFooter';
    const chunkText = 'Important finding about quantum optics.';
    const hit = locateChunkInBody(fullText, chunkText);
    expect(hit).not.toBeNull();
    expect(hit!.charStart).toBe(fullText.indexOf('Important'));
    expect(hit!.charEnd).toBeGreaterThan(hit!.charStart);
  });

  it('finishes quickly on pathological repeated near-match input (no ReDoS)', () => {
    const fullText = 'a '.repeat(20_000);
    const probe = 'a '.repeat(290) + 'nomatch';
    const start = performance.now();
    const flexHit = matchWhitespaceFlexible(fullText, probe);
    const elapsedMs = performance.now() - start;
    expect(flexHit).toBeNull();
    expect(elapsedMs).toBeLessThan(500);

    const unmatched = locateChunkInBody(fullText, 'completely-absent ' + probe);
    expect(unmatched).toEqual({
      charStart: -1,
      charEnd: -1,
      text: 'completely-absent ' + probe,
    });
  });
});

describe('extractAnchorOrder and linkifyDocumentAnchors (XC-07-006 documentHighlight side)', () => {
  it('scans raw [anchor] and pre-linkified (#cite:anchor) in a single document-order pass', () => {
    const body = 'First [[1](#cite:docA.s0.p1)], second [docB.s0.p1], third [[2](#cite:docC.s0.p1)].';
    expect(extractAnchorOrder(body)).toEqual(['docA.s0.p1', 'docB.s0.p1', 'docC.s0.p1']);
  });

  it('numbers raw citations after max existing pre-linkified number to prevent duplicate [1] badges', () => {
    const bodyA = 'Claim [[1](#cite:docA.s0.p1)] and extra [docB.s0.p1].';
    const orderA = extractAnchorOrder(bodyA);
    expect(linkifyDocumentAnchors(bodyA, orderA)).toBe(
      'Claim [[1](#cite:docA.s0.p1)] and extra [2](#cite:docB.s0.p1).',
    );

    // Even when a raw citation precedes a pre-linkified [[1](#cite:...)], it must not collide with [1]
    const bodyB = 'Early [docB.s0.p1], known [[1](#cite:docA.s0.p1)], web [[2](https://example.com)], repeat [docB.s0.p1].';
    const orderB = extractAnchorOrder(bodyB);
    expect(orderB).toEqual(['docB.s0.p1', 'docA.s0.p1']);
    expect(linkifyDocumentAnchors(bodyB, orderB)).toBe(
      'Early [3](#cite:docB.s0.p1), known [[1](#cite:docA.s0.p1)], web [[2](https://example.com)], repeat [3](#cite:docB.s0.p1).',
    );
  });

  it('preserves sequential numbering for pure raw citations', () => {
    const body = 'A [docA.s0.p1], B [docB.s0.p1], again [docA.s0.p1].';
    const order = extractAnchorOrder(body);
    expect(order).toEqual(['docA.s0.p1', 'docB.s0.p1']);
    expect(linkifyDocumentAnchors(body, order)).toBe(
      'A [1](#cite:docA.s0.p1), B [2](#cite:docB.s0.p1), again [1](#cite:docA.s0.p1).',
    );
  });

  it('normalizes grouped citations [a, b] outside code and skips inline/fenced code (XC-07-007 & FILE-21-002)', () => {
    const body = [
      'Inline `[d9.s0.p1]` and grouped code `[d8.s0.p1, d7.s0.p1]`.',
      '```ts',
      'const ref = "[d6.s0.p1]";',
      'const pre = "[[9](#cite:d5.s0.p1)] [[8](https://example.com)]";',
      '```',
      '~~~',
      '[d4.s0.p1]',
      '~~~',
      'Prose grouped [docA.s0.p1, docB.s0.p1] and single [docC.s0.p1].',
    ].join('\n');

    const order = extractAnchorOrder(body);
    expect(order).toEqual(['docA.s0.p1', 'docB.s0.p1', 'docC.s0.p1']);

    const linked = linkifyDocumentAnchors(body, order);
    expect(linked).toContain('Inline `[d9.s0.p1]` and grouped code `[d8.s0.p1, d7.s0.p1]`.');
    expect(linked).toContain('```ts\nconst ref = "[d6.s0.p1]";\nconst pre = "[[9](#cite:d5.s0.p1)] [[8](https://example.com)]";\n```');
    expect(linked).toContain('~~~\n[d4.s0.p1]\n~~~');
    expect(linked).toContain('Prose grouped [1](#cite:docA.s0.p1)[2](#cite:docB.s0.p1) and single [3](#cite:docC.s0.p1).');
  });
});

describe('snapHighlightBounds fence-token boundary safety (FILE-70-02)', () => {
  const doc = 'intro\n```js\nconst x = 1;\n```\noutro\n```py\ny = 2\n```\nend';
  const open1 = doc.indexOf('```js');
  const close1 = doc.indexOf('```', open1 + 3);
  const open2 = doc.indexOf('```py');

  function countTripleBackticks(s: string): number {
    return (s.match(/```/g) || []).length;
  }

  function expectBalancedPartitions(text: string, start: number, end: number): void {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(start);
    expect(end).toBeLessThanOrEqual(text.length);
    const before = text.slice(0, start);
    const highlighted = text.slice(start, end);
    const after = text.slice(end);
    expect(countTripleBackticks(before) % 2).toBe(0);
    expect(countTripleBackticks(highlighted) % 2).toBe(0);
    expect(countTripleBackticks(after) % 2).toBe(0);
  }

  it('snaps end to close1 + 3 when rawEnd lands inside the closing ``` token (no skip to next block)', () => {
    for (const offset of [1, 2]) {
      const { start, end } = snapHighlightBounds(doc, open1 + 6, close1 + offset);
      expect(start).toBe(open1);
      expect(end).toBe(close1 + 3);
      expect(end).toBeLessThan(open2);
      expectBalancedPartitions(doc, start, end);
    }
  });

  it('snaps start to open1 when rawStart lands inside an opening ``` token', () => {
    for (const offset of [1, 2]) {
      const { start, end } = snapHighlightBounds(doc, open1 + offset, close1 + 3);
      expect(start).toBe(open1);
      expect(end).toBe(close1 + 3);
      expectBalancedPartitions(doc, start, end);
    }
  });

  it('snaps start past closing ``` token when rawStart lands inside a closing fence', () => {
    for (const offset of [1, 2]) {
      const { start, end } = snapHighlightBounds(doc, close1 + offset, open2);
      expect(start).toBe(close1 + 3);
      expect(end).toBe(open2);
      expectBalancedPartitions(doc, start, end);
    }
  });

  it('snaps end cleanly when rawEnd lands inside an opening ``` token (closed and unclosed blocks)', () => {
    const closed = snapHighlightBounds(doc, 0, open1 + 1);
    expect(closed.start).toBe(0);
    expect(closed.end).toBe(close1 + 3);
    expectBalancedPartitions(doc, closed.start, closed.end);

    const unclosedDoc = 'intro\n```js\nconst x = 1;';
    const unclosedOpen = unclosedDoc.indexOf('```');
    const unclosed = snapHighlightBounds(unclosedDoc, 0, unclosedOpen + 2);
    expect(unclosed.start).toBe(0);
    expect(unclosed.end).toBe(unclosedOpen);
    expect(unclosedDoc.slice(0, unclosed.end)).toBe('intro\n');
    expect(unclosedDoc.slice(unclosed.end)).toBe('```js\nconst x = 1;');
  });
});
