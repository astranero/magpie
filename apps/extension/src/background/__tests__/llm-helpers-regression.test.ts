import { describe, it, expect, vi } from 'vitest';
import { consumeSseStream, createStreamSink, resolveModelsEndpoint } from '../llm-helpers';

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
