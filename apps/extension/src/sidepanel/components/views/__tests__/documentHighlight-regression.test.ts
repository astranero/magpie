import { describe, it, expect } from 'vitest';
import {
  locateChunkInBody,
  matchWhitespaceFlexible,
  safeHostname,
  safeHttpUrl,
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
