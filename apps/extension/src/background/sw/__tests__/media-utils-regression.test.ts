import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataUrlToBlob, fetchViaJina, isPrivateOrLocalHostname, validateJinaUrl } from '../media-utils';

describe('fetchViaJina SSRF and credential leak guard (FILE-63-FILE-63-6)', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  const originalFetch = globalThis.fetch;
  let storageData: Record<string, unknown>;
  let fetchMock: ReturnType<typeof vi.fn<[RequestInfo | URL, RequestInit?], Promise<Response>>>;

  beforeEach(() => {
    storageData = {};
    fetchMock = vi.fn<[RequestInfo | URL, RequestInit?], Promise<Response>>(
      async () => new Response('Title: Test\nMarkdown Content:\nHello world', { status: 200 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    g.chrome = {
      storage: {
        local: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (k in storageData) out[k] = storageData[k];
            }
            return out;
          }),
        },
      },
    };
  });

  afterEach(() => {
    g.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  });

  it.each([
    'http://localhost/secret.pdf',
    'http://localhost:3000/secret.pdf',
    'https://api.localhost/doc.pdf',
    'http://localhost./doc.pdf',
    'http://127.0.0.1/secret.pdf',
    'http://127.0.0.1:8080/doc',
    'http://127.42.0.1/doc',
    'http://0.0.0.0/doc',
    'http://2130706433/decimal-loopback',
    'http://0x7f000001/hex-loopback',
    'http://127.1/short-loopback',
    'http://10.0.0.5/intranet.pdf',
    'http://172.16.0.1/rfc1918',
    'http://172.31.255.254/rfc1918',
    'http://192.168.1.10/router',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/cgnat-tailscale',
    'http://100.127.255.254/cgnat-upper',
    'http://224.0.0.1/multicast',
    'http://[::1]:8080/ipv6-loopback',
    'http://[::]/ipv6-unspecified',
    'http://[fc00::1]/ula',
    'http://[fd12:3456::1]/ula',
    'http://[fe80::1]/link-local',
    'http://[::ffff:127.0.0.1]/mapped-loopback',
    'http://[::ffff:192.168.1.1]/mapped-rfc1918',
    'http://[::ffff:169.254.169.254]/mapped-imds',
    'http://[::ffff:10.0.0.1]/mapped-10',
    'http://[64:ff9b::127.0.0.1]/nat64-loopback',
    'http://intranet/wiki.pdf',
    'https://printer.local/doc.pdf',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://nas.home.arpa/file.pdf',
    'https://files.corp/report.pdf',
    'https://user:pass@example.com/private.pdf',
    'https://token-only@example.com/private.pdf',
    'https://:secret@example.com/private.pdf',
    'file:///etc/passwd',
    'chrome-extension://abcdef/page.html',
    'ftp://example.com/file.pdf',
    'not a url',
  ])('blocks %s without calling r.jina.ai', async (blockedUrl) => {
    await expect(fetchViaJina(blockedUrl)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/paper.pdf',
    'http://arxiv.org/pdf/2401.00001',
    'https://93.184.216.34/doc.pdf',
    'https://172.15.0.1/public-below-rfc1918',
    'https://172.32.0.1/public-above-rfc1918',
    'https://100.63.0.1/public-below-cgnat',
    'https://100.128.0.1/public-above-cgnat',
    'https://[2606:4700:4700::1111]/public-ipv6',
  ])('allows public URL %s', async (allowedUrl) => {
    const md = await fetchViaJina(allowedUrl);
    expect(md).toBe('Hello world');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://r.jina.ai/${new URL(allowedUrl).href}`);
  });

  it('strips URL fragments before forwarding to r.jina.ai', async () => {
    await fetchViaJina('https://example.com/paper.pdf#access_token=supersecret');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://r.jina.ai/https://example.com/paper.pdf',
      expect.objectContaining({ headers: { Accept: 'text/plain' } })
    );
  });

  it('still respects jinaReaderEnabled=false before fetching', async () => {
    storageData.jinaReaderEnabled = false;
    await expect(fetchViaJina('https://example.com/paper.pdf')).rejects.toThrow(/disabled/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validateJinaUrl and isPrivateOrLocalHostname fail closed on malformed IPv6', () => {
    expect(isPrivateOrLocalHostname('[::1::2]')).toBe(true);
    expect(isPrivateOrLocalHostname('')).toBe(true);
    expect(() => validateJinaUrl('https://user:pw@example.com/x')).toThrow(/credentials/i);
  });
});

describe('dataUrlToBlob media-type parameters (FILE-63-FILE-63-3)', () => {
  it('parses data URLs with ;charset=utf-8;base64 parameters', async () => {
    const blob = await dataUrlToBlob('data:image/svg+xml;charset=utf-8;base64,PHN2Zz48L3N2Zz4=');
    expect(blob.type).toBe('image/svg+xml');
    expect(await blob.text()).toBe('<svg></svg>');
  });

  it('parses non-base64 data URLs with ;utf8 or ;charset=utf-8 parameters', async () => {
    const rawSvg = await dataUrlToBlob('data:image/svg+xml;utf8,<svg width="100%"></svg>');
    expect(rawSvg.type).toBe('image/svg+xml');
    expect(await rawSvg.text()).toBe('<svg width="100%"></svg>');

    const encodedSvg = await dataUrlToBlob('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E');
    expect(encodedSvg.type).toBe('image/svg+xml');
    expect(await encodedSvg.text()).toBe('<svg></svg>');
  });

  it('defaults MIME type to image/png when omitted or parameter-only', async () => {
    const b1 = await dataUrlToBlob('data:;charset=utf-8;base64,SGVsbG8=');
    expect(b1.type).toBe('image/png');
    expect(await b1.text()).toBe('Hello');

    const b2 = await dataUrlToBlob('data:,hello%20world');
    expect(b2.type).toBe('image/png');
    expect(await b2.text()).toBe('hello world');
  });

  it('rejects non-data URLs with bad data URL error', async () => {
    await expect(dataUrlToBlob('https://example.com/img.png')).rejects.toThrow('bad data URL');
  });
});
