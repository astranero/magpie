import { describe, it, expect } from 'vitest';
import { BLOCKED_DOMAINS } from '../sources';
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
