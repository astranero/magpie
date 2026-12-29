import { describe, it, expect } from 'vitest';
import { sanitizeMarkdownUrl, sanitizeMarkdownLink, sanitizeMarkdownImage } from '../markdown-safety';

describe('sanitizeMarkdownUrl', () => {
  it('allows safe web, mailto, and internal citation/hash links', () => {
    expect(sanitizeMarkdownLink('https://example.com/paper?a=1#s2')).toBe('https://example.com/paper?a=1#s2');
    expect(sanitizeMarkdownLink('http://localhost:3000/docs')).toBe('http://localhost:3000/docs');
    expect(sanitizeMarkdownLink('mailto:user@example.com')).toBe('mailto:user@example.com');
    expect(sanitizeMarkdownLink('#cite:d1.s0.p2')).toBe('#cite:d1.s0.p2');
    expect(sanitizeMarkdownLink('#section-heading')).toBe('#section-heading');
    expect(sanitizeMarkdownLink('/relative/path')).toBe('/relative/path');
  });

  it('blocks javascript, vbscript, file, and all data URIs on links', () => {
    expect(sanitizeMarkdownLink('javascript:alert(1)')).toBe('');
    expect(sanitizeMarkdownLink('  JaVaScRiPt:alert(1)')).toBe('');
    expect(sanitizeMarkdownLink('java\tscript:alert(1)')).toBe('');
    expect(sanitizeMarkdownLink('vbscript:msgbox(1)')).toBe('');
    expect(sanitizeMarkdownLink('file:///etc/passwd')).toBe('');
    expect(sanitizeMarkdownLink('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeMarkdownLink('data:image/svg+xml,<svg onload=alert(1)>')).toBe('');
    expect(sanitizeMarkdownLink('data:image/png;base64,iVBORw0KGgo=')).toBe('');
  });

  it('allows raster data URIs and https/blob URLs for images, but blocks svg and scripts', () => {
    expect(sanitizeMarkdownImage('https://cdn.example.com/plot.png')).toBe('https://cdn.example.com/plot.png');
    expect(sanitizeMarkdownImage('blob:chrome-extension://abc/123')).toBe('blob:chrome-extension://abc/123');
    expect(sanitizeMarkdownImage('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(sanitizeMarkdownImage('data:image/webp;base64,UklGRh4=')).toBe('data:image/webp;base64,UklGRh4=');
    expect(sanitizeMarkdownImage('data:image/svg+xml;base64,PHN2Zz4=')).toBe('');
    expect(sanitizeMarkdownImage('data:image/svg+xml,<svg onload=alert(1)>')).toBe('');
    expect(sanitizeMarkdownImage('javascript:alert(1)')).toBe('');
  });

  it('defaults sanitizeMarkdownUrl to safe link rules and rejects empty/whitespace', () => {
    expect(sanitizeMarkdownUrl('')).toBe('');
    expect(sanitizeMarkdownUrl('   ')).toBe('');
    expect(sanitizeMarkdownUrl('data:text/plain,hello')).toBe('');
    expect(sanitizeMarkdownUrl('https://arxiv.org/abs/2401.00001')).toBe('https://arxiv.org/abs/2401.00001');
  });

  it('blocks protocol-relative (//) and obfuscated slash URLs on links and images', () => {
    expect(sanitizeMarkdownLink('//evil.example/path')).toBe('');
    expect(sanitizeMarkdownLink('\u0001//evil.example/path')).toBe('');
    expect(sanitizeMarkdownLink('/\t/evil.example/path')).toBe('');
    expect(sanitizeMarkdownLink('/\\evil.example/path')).toBe('');
    expect(sanitizeMarkdownLink('\\\\evil.example/path')).toBe('');
    expect(sanitizeMarkdownLink('///evil.example/path')).toBe('');

    expect(sanitizeMarkdownImage('//evil.example/img.png')).toBe('');
    expect(sanitizeMarkdownImage('\u0001//evil.example/img.png')).toBe('');
    expect(sanitizeMarkdownImage('/\t/evil.example/img.png')).toBe('');
    expect(sanitizeMarkdownImage('/\\evil.example/img.png')).toBe('');
    expect(sanitizeMarkdownImage('/images/local-fig.png')).toBe('/images/local-fig.png');

    expect(sanitizeMarkdownUrl('//evil.example/path')).toBe('');
    expect(sanitizeMarkdownUrl('//evil.example/img.png', 'src')).toBe('');
  });
});
