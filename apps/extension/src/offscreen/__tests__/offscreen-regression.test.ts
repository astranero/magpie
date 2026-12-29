import { describe, it, expect, vi } from 'vitest';
import {
  prestripHtml,
  readResponseBytesWithLimit,
} from '../offscreen-helpers';

function makeStreamResponse(
  chunks: Uint8Array[],
  opts: { contentLength?: number; onCancel?: () => void } = {},
): { res: Response; pulls: () => number } {
  let index = 0;
  let pullCount = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount++;
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  const headers = new Headers();
  if (opts.contentLength !== undefined) {
    headers.set('content-length', String(opts.contentLength));
  }
  return {
    res: new Response(stream, { status: 200, headers }),
    pulls: () => pullCount,
  };
}

describe('offscreen-helpers regression tests', () => {
  describe('FILE-08-01: readResponseBytesWithLimit', () => {
    it('reads chunked streams within the byte limit and concatenates bytes accurately', async () => {
      const c1 = new Uint8Array([1, 2, 3]);
      const c2 = new Uint8Array([4, 5]);
      const { res } = makeStreamResponse([c1, c2]);

      const bytes = await readResponseBytesWithLimit(res, 10);
      expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5]);
    });

    it('rejects immediately on oversize GET Content-Length without pulling body chunks', async () => {
      const onCancel = vi.fn();
      const { res, pulls } = makeStreamResponse([new Uint8Array(100)], {
        contentLength: 40 * 1024 * 1024,
        onCancel,
      });

      await expect(readResponseBytesWithLimit(res, 30 * 1024 * 1024))
        .rejects.toThrow(/PDF too large to parse safely \(40 MB\)/);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(pulls()).toBe(0);
    });

    it('cancels chunked stream as soon as cumulative bytes exceed limit (never buffers whole stream)', async () => {
      const onCancel = vi.fn();
      // 10 chunks of 400 bytes = 4000 bytes total; limit is 1000 bytes -> must abort at chunk 3.
      const chunks = Array.from({ length: 10 }, () => new Uint8Array(400).fill(7));
      const { res, pulls } = makeStreamResponse(chunks, { onCancel });

      await expect(readResponseBytesWithLimit(res, 1000))
        .rejects.toThrow(/PDF too large to parse safely/);
      expect(onCancel).toHaveBeenCalledTimes(1);
      // Should stop right after exceeding 1000 bytes (3 chunks = 1200 bytes), far before all 10 chunks.
      expect(pulls()).toBeLessThanOrEqual(4);
    });
  });

  describe('XC-09-01: prestripHtml preserves JSON-LD while stripping executable scripts', () => {
    it('preserves inline application/ld+json script blocks and strips regular/external scripts', () => {
      const html = `
        <html>
          <head>
            <script src="https://cdn.example.com/app.js"></script>
            <script>window.evil = true;</script>
            <script id="ld" type="application/ld+json">{"@type":"Product","name":"Magpie Bike","price":"1299"}</script>
            <script type='application/ld+json; charset=utf-8'>{"@type":"Offer","availability":"InStock"}</script>
            <script type="application/ld+json" src="https://evil.example/ld.js">{"should":"strip"}</script>
            <script src="self-closing.js" />
            <style>body { color: red; }</style>
            <link rel="stylesheet" href="a.css">
          </head>
          <body>
            <!-- secret comment -->
            <p>Main article body</p>
            <svg><path d="M0 0"/></svg>
            <template><div>ignored</div></template>
          </body>
        </html>
      `;

      const stripped = prestripHtml(html);
      expect(stripped).toContain('<script type="application/ld+json">{"@type":"Product","name":"Magpie Bike","price":"1299"}</script>');
      expect(stripped).toContain('<script type="application/ld+json">{"@type":"Offer","availability":"InStock"}</script>');
      expect(stripped).not.toContain('window.evil');
      expect(stripped).not.toContain('cdn.example.com');
      expect(stripped).not.toContain('evil.example');
      expect(stripped).not.toContain('self-closing.js');
      expect(stripped).not.toContain('<style>');
      expect(stripped).not.toContain('<link');
      expect(stripped).not.toContain('<svg>');
      expect(stripped).not.toContain('<template>');
      expect(stripped).not.toContain('secret comment');
      expect(stripped).toContain('<p>Main article body</p>');
    });

    it('strips unclosed script tags at truncation boundary without eating surrounding markup', () => {
      const html = '<p>Before</p><script type="application/ld+json">{"truncated": true';
      const stripped = prestripHtml(html);
      expect(stripped).toContain('<p>Before</p>');
      expect(stripped).not.toContain('<script');
    });
  });
});
