import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NLI_FALLBACK_RESULT } from '../inference-helpers';

const hfMocks = vi.hoisted(() => ({
  env: { backends: { onnx: { wasm: { wasmPaths: '' } } }, allowLocalModels: true },
  pipeline: vi.fn(),
  tokenizerFromPretrained: vi.fn(),
  modelFromPretrained: vi.fn(),
}));

vi.mock('@huggingface/transformers', () => ({
  env: hfMocks.env,
  pipeline: hfMocks.pipeline,
  AutoTokenizer: { from_pretrained: hfMocks.tokenizerFromPretrained },
  AutoModelForSequenceClassification: { from_pretrained: hfMocks.modelFromPretrained },
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface WorkerHarness {
  send: (msg: unknown) => void;
  waitForResponse: (id: number) => Promise<any>;
  messages: any[];
}

async function bootWorker(): Promise<WorkerHarness> {
  vi.resetModules();
  const messages: any[] = [];
  const waiters = new Map<number, (msg: any) => void>();
  const mockSelf: any = {
    onmessage: null,
    postMessage: vi.fn((msg: any) => {
      messages.push(msg);
      const w = waiters.get(msg?.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }),
  };
  (globalThis as any).self = mockSelf;

  await import('../inference.worker');

  return {
    messages,
    send: (msg: unknown) => {
      mockSelf.onmessage({ data: msg } as MessageEvent);
    },
    waitForResponse: (id: number) => {
      const existing = messages.find(m => m?.id === id);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => waiters.set(id, resolve));
    },
  };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

describe('inference.worker regression tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).self;
  });

  it('FILE-29-1: rebuilds NLI model on the next batch after resetModelPair("nli") instead of reusing disposed session', async () => {
    let modelLoadCount = 0;
    const disposeCalls: number[] = [];

    hfMocks.tokenizerFromPretrained.mockImplementation(async () => {
      return vi.fn(async (premises: string[]) => ({ count: premises.length }));
    });

    hfMocks.modelFromPretrained.mockImplementation(async () => {
      const instanceId = ++modelLoadCount;
      let disposed = false;
      const modelFn: any = vi.fn(async (inputs: { count: number }) => {
        if (disposed) throw new Error(`Use-after-dispose on NLI model #${instanceId}`);
        if (instanceId === 1) {
          throw new Error('WASM std::bad_alloc on batch 1');
        }
        // Batch 2 on fresh model #2 returns high entailment logits (index 2).
        const data = new Float32Array(inputs.count * 3);
        for (let i = 0; i < inputs.count; i++) {
          data[i * 3 + 0] = -4;
          data[i * 3 + 1] = -2;
          data[i * 3 + 2] = 6;
        }
        return { logits: { data, dims: [inputs.count, 3] } };
      });
      modelFn.config = { id2label: { 0: 'contradiction', 1: 'neutral', 2: 'entailment' } };
      modelFn.dispose = vi.fn(async () => {
        disposed = true;
        disposeCalls.push(instanceId);
      });
      return modelFn;
    });

    const worker = await bootWorker();
    // 10 pairs = 2 batches (8 + 2)
    const pairs = Array.from({ length: 10 }, (_, i) => ({
      premise: `Premise number ${i}`,
      claim: `Claim number ${i}`,
    }));
    worker.send({ id: 1, type: 'nli', pairs });

    const res = await worker.waitForResponse(1);
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(10);
    // Batch 1 fell back after OOM and disposed model #1.
    for (let i = 0; i < 8; i++) {
      expect(res.results[i]).toEqual(NLI_FALLBACK_RESULT);
    }
    expect(disposeCalls).toEqual([1]);
    // Batch 2 rebuilt model #2 and produced genuine high-entailment scores.
    expect(modelLoadCount).toBe(2);
    for (let i = 8; i < 10; i++) {
      expect(res.results[i].entailment).toBeGreaterThan(0.95);
    }
  });

  it('FILE-29-1: propagates initial NLI model load failure instead of silently returning per-batch fallbacks', async () => {
    hfMocks.tokenizerFromPretrained.mockRejectedValueOnce(new Error('offline download failure'));
    const worker = await bootWorker();
    worker.send({
      id: 2,
      type: 'nli',
      pairs: [{ premise: 'Earth orbits the Sun.', claim: 'The Sun is orbited by Earth.' }],
    });

    const res = await worker.waitForResponse(2);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('offline download failure');
  });

  it('FILE-29-2: superseded wasm embedder load from init disposes itself and does not overwrite webgpu embedder', async () => {
    const wasmLoad = deferred<any>();
    const webgpuLoad = deferred<any>();
    const wasmDispose = vi.fn(async () => {});
    const webgpuDispose = vi.fn(async () => {});

    const wasmExtractor: any = vi.fn(async (texts: string[]) => ({
      data: new Float32Array(texts.length * 2).fill(1),
      dims: [texts.length, 2],
    }));
    wasmExtractor.dispose = wasmDispose;

    const webgpuExtractor: any = vi.fn(async (texts: string[]) => ({
      data: new Float32Array(texts.length * 2).fill(2),
      dims: [texts.length, 2],
    }));
    webgpuExtractor.dispose = webgpuDispose;

    hfMocks.pipeline.mockImplementation((_task: string, _id: string, opts: { device: string }) => {
      return opts.device === 'wasm' ? wasmLoad.promise : webgpuLoad.promise;
    });
    // Keep reranker warmup quiet.
    hfMocks.tokenizerFromPretrained.mockResolvedValue(vi.fn());
    hfMocks.modelFromPretrained.mockResolvedValue(vi.fn());

    const worker = await bootWorker();
    // 1. init starts wasm embedder load without awaiting it
    worker.send({ type: 'init', wasmPaths: '/transformers/', device: 'wasm' });
    await flushMicrotasks();
    // 2. set_device switches to webgpu BEFORE wasm finishes loading
    worker.send({ type: 'set_device', device: 'webgpu' });
    await flushMicrotasks();

    // 3. webgpu finishes first, then slow wasm finishes later
    webgpuLoad.resolve(webgpuExtractor);
    await flushMicrotasks();
    wasmLoad.resolve(wasmExtractor);
    await flushMicrotasks();

    // Superseded wasm pipeline MUST be disposed and webgpu MUST remain active.
    expect(wasmDispose).toHaveBeenCalledTimes(1);
    expect(webgpuDispose).not.toHaveBeenCalled();

    worker.send({ id: 3, type: 'embed', texts: ['hello'], kind: 'query' });
    const res = await worker.waitForResponse(3);
    expect(res.ok).toBe(true);
    expect(webgpuExtractor).toHaveBeenCalledTimes(1);
    expect(wasmExtractor).not.toHaveBeenCalled();
    expect(res.embeddings).toEqual([[2, 2]]);
  });

  it('XC-04-05: serializes concurrent embed and set_device messages so a model is never disposed mid-inference', async () => {
    const events: string[] = [];
    const firstEmbedGate = deferred<void>();
    const wasmDisposeGate = deferred<void>();

    const wasmExtractor: any = vi.fn(async (texts: string[]) => {
      events.push('embed1:start');
      await firstEmbedGate.promise;
      events.push('embed1:end');
      return { data: new Float32Array(texts.length * 2).fill(1), dims: [texts.length, 2] };
    });
    wasmExtractor.dispose = vi.fn(async () => {
      events.push('wasm:dispose:start');
      await wasmDisposeGate.promise;
      events.push('wasm:dispose:end');
    });

    const webgpuExtractor: any = vi.fn(async (texts: string[]) => {
      events.push('embed2:run');
      return { data: new Float32Array(texts.length * 2).fill(9), dims: [texts.length, 2] };
    });
    webgpuExtractor.dispose = vi.fn(async () => {});

    hfMocks.pipeline.mockImplementation(async (_task: string, _id: string, opts: { device: string }) => {
      return opts.device === 'wasm' ? wasmExtractor : webgpuExtractor;
    });

    const worker = await bootWorker();
    // Queue embed #1 (wasm), then immediately queue set_device (webgpu), then embed #2.
    worker.send({ id: 10, type: 'embed', texts: ['first'], kind: 'passage' });
    worker.send({ type: 'set_device', device: 'webgpu' });
    worker.send({ id: 11, type: 'embed', texts: ['second'], kind: 'passage' });

    await flushMicrotasks();
    // While embed #1 is mid-inference, set_device MUST NOT have started disposing wasmExtractor.
    expect(events).toEqual(['embed1:start']);
    expect(wasmExtractor.dispose).not.toHaveBeenCalled();

    // Finish embed #1 -> now set_device runs and begins disposing wasmExtractor.
    firstEmbedGate.resolve();
    const res10 = await worker.waitForResponse(10);
    expect(res10.ok).toBe(true);
    await flushMicrotasks();
    expect(events).toEqual(['embed1:start', 'embed1:end', 'wasm:dispose:start']);

    // Finish dispose -> embed #2 runs on fresh webgpuExtractor.
    wasmDisposeGate.resolve();
    const res11 = await worker.waitForResponse(11);
    expect(res11.ok).toBe(true);
    expect(res11.embeddings).toEqual([[9, 9]]);
    expect(events).toEqual([
      'embed1:start',
      'embed1:end',
      'wasm:dispose:start',
      'wasm:dispose:end',
      'embed2:run',
    ]);
  });

  it('FILE-29-3: propagates reranker model-load failure as ok:false without per-batch retries or fabricated 0 logits', async () => {
    hfMocks.tokenizerFromPretrained.mockRejectedValue(new Error('offline: cannot download reranker'));
    hfMocks.modelFromPretrained.mockRejectedValue(new Error('offline: cannot download reranker'));

    const worker = await bootWorker();
    // 35 passages = 3 batches of 16 (16 + 16 + 3)
    const passages = Array.from({ length: 35 }, (_, i) => `Passage content ${i}`);
    worker.send({ id: 20, type: 'rerank', query: 'magpie architecture', passages });

    const res = await worker.waitForResponse(20);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('offline: cannot download reranker');
    expect(res.scores).toBeUndefined();
    // Primary + fallback tried ONCE total (2 calls), NOT 2 * 3 = 6 per-batch download retries.
    expect(hfMocks.tokenizerFromPretrained).toHaveBeenCalledTimes(2);
  });

  it('FILE-29-3: recovers from a batch runtime OOM by resetting reranker and scoring remaining batches', async () => {
    let loadCount = 0;
    const disposeCalls: number[] = [];

    hfMocks.tokenizerFromPretrained.mockImplementation(async () => {
      return vi.fn(async (queries: string[]) => ({ count: queries.length }));
    });
    hfMocks.modelFromPretrained.mockImplementation(async () => {
      const id = ++loadCount;
      let disposed = false;
      const modelFn: any = vi.fn(async (inputs: { count: number }) => {
        if (disposed) throw new Error(`Use-after-dispose on reranker #${id}`);
        if (id === 1) throw new Error('WASM std::bad_alloc during rerank batch 1');
        const data = new Float32Array(inputs.count);
        for (let i = 0; i < inputs.count; i++) data[i] = 2.5 + i;
        return { logits: { data } };
      });
      modelFn.dispose = vi.fn(async () => {
        disposed = true;
        disposeCalls.push(id);
      });
      return modelFn;
    });

    const worker = await bootWorker();
    // 20 passages = 2 batches (16 + 4)
    const passages = Array.from({ length: 20 }, (_, i) => `Doc snippet ${i}`);
    worker.send({ id: 21, type: 'rerank', query: 'query', passages });

    const res = await worker.waitForResponse(21);
    expect(res.ok).toBe(true);
    expect(res.scores).toHaveLength(20);
    // Batch 1 fell back to neutral 0 logits and disposed poisoned session #1
    expect(res.scores.slice(0, 16)).toEqual(Array(16).fill(0));
    expect(disposeCalls).toEqual([1]);
    // Batch 2 rebuilt model #2 and produced genuine logits
    expect(loadCount).toBe(2);
    expect(res.scores.slice(16)).toEqual([2.5, 3.5, 4.5, 5.5]);
  });
});
