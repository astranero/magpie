import { describe, it, expect, vi } from 'vitest';
import {
  consumeSseStream,
  createCoalescedEmitter,
  createStreamSink,
  handleJsonStreamFallback,
  processSseLine,
  resolveChatEndpoint,
  resolveModelsEndpoint,
} from '../llm-helpers';

function makeChunkStream(
  chunks: Uint8Array[],
  onCancel?: () => void
): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe('consumeSseStream regressions', () => {
  it('processes the final SSE data line when EOF has no trailing newline', async () => {
    const encoder = new TextEncoder();
    const body = makeChunkStream([
      encoder.encode('data: {"choices":[{"delta":{"content":"hello "}}]}\n'),
      encoder.encode('data: {"choices":[{"delta":{"content":"world"}}]}'),
    ]);

    let out = '';
    const ac = new AbortController();
    const sink = createStreamSink((d) => { out += d; }, undefined, ac.signal);

    await consumeSseStream(body, sink);

    expect(out).toBe('hello world');
    expect(body.locked).toBe(false);
  });

  it('flushes multi-byte UTF-8 sequences split across chunks at EOF without trailing newline', async () => {
    const fullBytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"café 🚀"}}]}');
    const splitAt = fullBytes.length - 4; // split inside multi-byte emoji sequence
    const body = makeChunkStream([fullBytes.slice(0, splitAt), fullBytes.slice(splitAt)]);

    let out = '';
    const ac = new AbortController();
    const sink = createStreamSink((d) => { out += d; }, undefined, ac.signal);

    await consumeSseStream(body, sink);

    expect(out).toBe('café 🚀');
    expect(body.locked).toBe(false);
  });

  it('cancels the stream and releases the reader lock on early [DONE]', async () => {
    const encoder = new TextEncoder();
    const onCancel = vi.fn();
    const body = makeChunkStream(
      [
        encoder.encode('data: {"choices":[{"delta":{"content":"done-part"}}]}\ndata: [DONE]\n'),
        encoder.encode('data: {"choices":[{"delta":{"content":"should-not-read"}}]}\n'),
      ],
      onCancel,
    );

    let out = '';
    const ac = new AbortController();
    const sink = createStreamSink((d) => { out += d; }, undefined, ac.signal);

    await consumeSseStream(body, sink);

    expect(out).toBe('done-part');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('releases reader lock and flushes prior content if the stream errors mid-read', async () => {
    const encoder = new TextEncoder();
    let count = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count++ === 0) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n'));
        } else {
          controller.error(new Error('network reset'));
        }
      },
    });

    let out = '';
    const ac = new AbortController();
    const sink = createStreamSink((d) => { out += d; }, undefined, ac.signal);

    await expect(consumeSseStream(body, sink)).rejects.toThrow('network reset');
    expect(out).toBe('partial');
    expect(body.locked).toBe(false);
  });
});

describe('resolveModelsEndpoint', () => {
  it('normalizes valid endpoints and rejects unsafe schemes', () => {
    expect(resolveModelsEndpoint('https://api.example.com/v1')).toBe('https://api.example.com/v1/models');
    expect(resolveModelsEndpoint('https://api.example.com/v1/chat/completions')).toBe('https://api.example.com/v1/models');
    expect(resolveModelsEndpoint('https://api.example.com/v1/chat/completions/')).toBe('https://api.example.com/v1/models');
    expect(resolveModelsEndpoint('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080/v1/models');
    expect(() => resolveModelsEndpoint('http://api.example.com/v1')).toThrow(/https:\/\//i);
    expect(() => resolveModelsEndpoint('ftp://api.example.com/v1')).toThrow(/https:\/\//i);
  });
});

describe('resolveChatEndpoint (FILE-58-6)', () => {
  it('trims whitespace and avoids duplicating /chat/completions when trailing slashes are present', () => {
    expect(resolveChatEndpoint('  https://api.example.com/v1  ')).toBe('https://api.example.com/v1/chat/completions');
    expect(resolveChatEndpoint('https://api.example.com/v1/chat/completions/')).toBe('https://api.example.com/v1/chat/completions');
    expect(resolveChatEndpoint('  https://api.example.com/v1/chat/completions///  ')).toBe('https://api.example.com/v1/chat/completions');
    expect(resolveChatEndpoint('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1/chat/completions');
    expect(resolveChatEndpoint('http://evil.example.com/v1')).toBe('');
  });
});

describe('stream abort buffer clearing (XC-06-005)', () => {
  it('createCoalescedEmitter.cancel clears buffered text while flush still emits pending text', () => {
    const emitted: string[] = [];
    const emitter = createCoalescedEmitter((chunk) => emitted.push(chunk), 5000, 128);
    emitter.push('hello');
    emitter.flush();
    expect(emitted).toEqual(['hello']);

    emitter.push('stale-after-cancel');
    emitter.cancel();
    emitter.flush();
    expect(emitted).toEqual(['hello']);
  });

  it('drops coalesced and post-abort deltas when AbortSignal fires before consumeSseStream finally flushAll', async () => {
    const encoder = new TextEncoder();
    const ac = new AbortController();
    let readCount = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (readCount++ === 0) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"buffered"}}]}\n'));
        } else {
          ac.abort(new DOMException('Aborted', 'AbortError'));
          controller.error(new DOMException('Aborted', 'AbortError'));
        }
      },
    });

    const deltas: string[] = [];
    const reasonings: string[] = [];
    const sink = createStreamSink(
      (d) => deltas.push(d),
      (r) => reasonings.push(r),
      ac.signal,
    );

    await expect(consumeSseStream(body, sink)).rejects.toThrow();
    sink.onContent('post-abort');
    sink.onReasoning('post-abort-reason');
    sink.emitReasoningRaw('post-abort-raw');
    sink.flushAll();

    expect(deltas).toEqual([]);
    expect(reasonings).toEqual([]);
  });
});

describe('mid-stream and HTTP 200 JSON error propagation (XC-06-006)', () => {
  it('throws formatted provider error when an SSE line carries an error object', async () => {
    const encoder = new TextEncoder();
    const body = makeChunkStream([
      encoder.encode('data: {"choices":[{"delta":{"content":"partial "}}]}\n'),
      encoder.encode('data: {"error":{"message":"Provider returned error","code":502,"metadata":{"raw":"upstream gateway down"}}}\n'),
    ]);

    let out = '';
    const ac = new AbortController();
    const sink = createStreamSink((d) => { out += d; }, undefined, ac.signal);

    await expect(consumeSseStream(body, sink)).rejects.toThrow(/502.*upstream gateway down/);
    expect(out).toBe('partial ');
    expect(body.locked).toBe(false);
  });

  it('still skips malformed incomplete JSON chunks without throwing', () => {
    const ac = new AbortController();
    const sink = createStreamSink(() => {}, undefined, ac.signal);
    expect(processSseLine('data: {"choices":[{"delta":', sink)).toBe(false);
  });

  it('throws formatted provider error on HTTP 200 JSON error payload in handleJsonStreamFallback', async () => {
    const res = new Response(
      JSON.stringify({ error: { message: 'Rate limited', code: 429, metadata: { retry_after_seconds: 12 } } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    const ac = new AbortController();
    const sink = createStreamSink(() => {}, undefined, ac.signal);

    await expect(handleJsonStreamFallback(res, sink)).rejects.toThrow(/429.*Rate limited.*12s/);
  });
});
