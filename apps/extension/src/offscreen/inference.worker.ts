// ─────────────────────────────────────────────
// Inference worker — embeddings + re-ranking, OFF the offscreen main thread
// ─────────────────────────────────────────────
// transformers.js (ONNX) inference is CPU/GPU-heavy and, run inline, blocks the
// document's main thread. The offscreen document is co-located in the same
// renderer process as the sidepanel, so that block FREEZES the chat UI for the
// whole embed/rerank. Running it in a dedicated Worker keeps every page's main
// thread free — the UI stays responsive while this thread does the math.
//
// `chrome.*` APIs are NOT available in a Worker, so the WASM base URL is passed
// in via the `init` message (the offscreen doc computes chrome.runtime.getURL).

import { env, pipeline, AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers';
import {
  NliPair,
  NliResult,
  NliLabelIndices,
  NLI_KEEP_RESULT,
  NLI_FALLBACK_RESULT,
  capEmbedText,
  disposeModel,
  sliceBatchEmbeddings,
  resolveNliLabelIndices,
  isNonLatinPair,
  decodeNliLogits,
} from './inference-helpers';

type Device = 'wasm' | 'webgpu';
type Req =
  | { type: 'init'; wasmPaths: string; device?: Device }
  | { type: 'set_device'; device: Device }
  | { id: number; type: 'embed'; texts: string[]; kind?: 'query' | 'passage' }
  | { id: number; type: 'rerank'; query: string; passages: string[] }
  | { id: number; type: 'nli'; pairs: NliPair[] };

// ── Embeddings ──
//
// multilingual-e5-small: 384-dim (schema-compatible with the old MiniLM
// store), 100+ languages, cross-lingual (a Finnish query matches English
// sources). E5 models REQUIRE role prefixes — "query: " for the search
// question, "passage: " for stored documents — or retrieval quality tanks.
// Old all-MiniLM embeddings are INCOMPATIBLE with this model: a storage-key
// migration in the service worker triggers a full re-index on first run.
const EMBED_MODEL_ID = 'Xenova/multilingual-e5-small';
export const EMBED_MODEL_TAG = 'multilingual-e5-small'; // storage marker (SW reads via offscreen)

// Default WASM — see getEmbedder. The offscreen doc can override via the
// `inferenceDevice` setting (init / set_device).
let embedDevice: Device = 'wasm';
let embedder: any = null;
let embedderPromise: Promise<any> | null = null;
async function getEmbedder() {
  if (embedder) return embedder;
  if (!embedderPromise) {
    embedderPromise = (async () => {
      try {
        embedder = await pipeline('feature-extraction', EMBED_MODEL_ID, { device: embedDevice });
      } catch (e) {
        if (embedDevice !== 'wasm') {
          console.warn(`[worker] ${embedDevice} embedder init failed, falling back to wasm:`, e);
          embedDevice = 'wasm';
          embedder = await pipeline('feature-extraction', EMBED_MODEL_ID, { device: 'wasm' });
        } else {
          throw e;
        }
      }
      return embedder;
    })().catch((e) => {
      embedderPromise = null;
      throw e;
    });
  }
  return embedderPromise;
}

// A std::bad_alloc from OrtRun leaves the WASM heap/session wedged — every
// subsequent call fails too. Tear the pipeline down so the next getEmbedder()
// rebuilds a fresh session on a clean heap instead of limping.
async function resetEmbedder(): Promise<void> {
  await disposeModel(embedder);
  embedder = null;
  embedderPromise = null;
}

async function embedSingleText(text: string): Promise<number[]> {
  const extractor = await getEmbedder();
  const output = await extractor(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data as Float32Array);
}

// One text at a time bounds peak allocation to a single capped sequence.
// We do NOT substitute a zero vector on failure: a zero embedding has
// cosine 0 with every query, so it silently corrupts retrieval.
async function embedSingleWithRetry(text: string): Promise<number[]> {
  try {
    return await embedSingleText(text);
  } catch {
    await resetEmbedder();
    try {
      return await embedSingleText(text);
    } catch (e2) {
      console.error('Failed to generate embedding after reset+retry:', e2);
      throw e2;
    }
  }
}

async function embedBatchSequential(batchTexts: string[]): Promise<number[][]> {
  const embeddings: number[][] = [];
  for (const text of batchTexts) {
    embeddings.push(await embedSingleWithRetry(text));
  }
  return embeddings;
}

async function processEmbedBatch(rawBatch: string[]): Promise<number[][]> {
  const batchTexts = rawBatch.map(capEmbedText);
  try {
    const extractor = await getEmbedder();
    const output = await extractor(batchTexts, { pooling: 'mean', normalize: true });
    return sliceBatchEmbeddings(output, batchTexts.length);
  } catch (batchErr) {
    // A batch OOM wedges the session — rebuild before the per-text retries,
    // otherwise they all fail on the same poisoned heap.
    console.warn('Batched embedding failed, resetting embedder and falling back to sequential:', batchErr);
    await resetEmbedder();
    return embedBatchSequential(batchTexts);
  }
}

async function generateEmbeddings(texts: string[], kind: 'query' | 'passage' = 'passage'): Promise<number[][]> {
  if (texts.length === 0) return [];
  // E5 role prefix — mandatory for retrieval quality.
  const prefix = kind === 'query' ? 'query: ' : 'passage: ';
  const prefixed = texts.map(t => prefix + t);

  // 8 caps how many capped sequences are padded together per OrtRun; throughput
  // loss is negligible next to model inference time.
  const MAX_BATCH_SIZE = 8;
  const embeddings: number[][] = [];
  for (let i = 0; i < prefixed.length; i += MAX_BATCH_SIZE) {
    embeddings.push(...(await processEmbedBatch(prefixed.slice(i, i + MAX_BATCH_SIZE))));
  }
  return embeddings;
}

// ── Re-ranking ──
// Scores are RAW LOGITS (not sigmoid probabilities) — the relevance gate,
// confidence check and faithfulness thresholds in lib/ are all calibrated in
// logit space (relevant ≳ 0, borderline ≈ -4, junk ≤ -8). Do NOT re-apply
// sigmoid here; it silently disables every downstream gate.

let tokenizer: any = null;
let rerankerModel: any = null;
let rerankerPromise: Promise<{ tokenizer: any; model: any }> | null = null;
const RERANK_MODEL_PRIMARY = 'onnx-community/bge-reranker-v2-m3-ONNX';
const RERANK_MODEL_FALLBACK = 'Xenova/ms-marco-MiniLM-L-6-v2';
async function getReranker() {
  if (tokenizer && rerankerModel) return { tokenizer, model: rerankerModel };
  if (!rerankerPromise) {
    rerankerPromise = (async () => {
      try {
        tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL_PRIMARY);
        rerankerModel = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL_PRIMARY);
      } catch (e) {
        console.warn(`[worker] ${RERANK_MODEL_PRIMARY} load failed, falling back to ${RERANK_MODEL_FALLBACK}:`, e);
        tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL_FALLBACK);
        rerankerModel = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL_FALLBACK);
      }
      return { tokenizer, model: rerankerModel };
    })().catch((e) => {
      rerankerPromise = null;
      throw e;
    });
  }
  return rerankerPromise;
}

// Bound peak allocation the same way the embedder does. Without this a single
// rerank of many long passages pads them ALL into one tensor, and if the
// tokenizer's model_max_length is the "no limit" sentinel, `truncation:true` is
// a no-op → the tensor explodes → OrtRun std::bad_alloc, which on a heavy deep-
// research run took down the whole offscreen renderer. ms-marco context is 512
// tokens; ~2000 chars stays under that for English.
const MAX_RERANK_CHARS = 2000;
const RERANK_MAX_LENGTH = 512;
const RERANK_BATCH = 16;

async function resetModelPair(kind: 'rerank' | 'nli'): Promise<void> {
  if (kind === 'rerank') {
    await disposeModel(rerankerModel);
    tokenizer = null;
    rerankerModel = null;
    rerankerPromise = null;
  } else {
    await disposeModel(nliModel);
    nliTokenizer = null;
    nliModel = null;
    nliPromise = null;
  }
}

async function rerank(query: string, passages: string[]): Promise<number[]> {
  const scores: number[] = [];
  for (let i = 0; i < passages.length; i += RERANK_BATCH) {
    const batch = passages.slice(i, i + RERANK_BATCH)
      .map(p => (p.length > MAX_RERANK_CHARS ? p.slice(0, MAX_RERANK_CHARS) : p));
    try {
      const { tokenizer: tok, model } = await getReranker();
      const inputs = await tok(Array(batch.length).fill(query), {
        text_pair: batch,
        padding: true,
        truncation: true,
        max_length: RERANK_MAX_LENGTH,   // force truncation even if model_max_length is the sentinel
      });
      const { logits } = await model(inputs);
      const data = logits.data as Float32Array;
      for (let j = 0; j < batch.length; j++) scores.push(data[j]);
    } catch (err) {
      // A batch OOM wedges the session — rebuild before continuing so the rest
      // of the run doesn't fail on a poisoned heap. Neutral score for this batch.
      console.warn('Rerank batch failed, resetting reranker:', err);
      await resetModelPair('rerank');
      for (let j = 0; j < batch.length; j++) scores.push(0);
    }
  }
  return scores;
}

// ── Natural Language Inference (NLI) ──

let nliTokenizer: any = null;
let nliModel: any = null;
let nliPromise: Promise<{ tokenizer: any; model: any }> | null = null;
async function getNliModel() {
  if (nliTokenizer && nliModel) return { tokenizer: nliTokenizer, model: nliModel };
  if (!nliPromise) {
    nliPromise = (async () => {
      const model_id = 'Xenova/nli-deberta-v3-small';
      nliTokenizer = await AutoTokenizer.from_pretrained(model_id);
      nliModel = await AutoModelForSequenceClassification.from_pretrained(model_id);
      return { tokenizer: nliTokenizer, model: nliModel };
    })().catch((e) => {
      nliPromise = null;
      throw e;
    });
  }
  return nliPromise;
}

async function scoreNliBatch(
  rawBatch: NliPair[],
  nli: { tokenizer: any; model: any },
  indices: NliLabelIndices,
): Promise<NliResult[]> {
  // Non-Latin pairs: keep (neutral) instead of letting an English-only model
  // hallucinate contradiction/entailment verdicts.
  const batch = rawBatch.map(p => (isNonLatinPair(p) ? null : p));
  if (batch.every(b => b === null)) {
    return batch.map(() => ({ ...NLI_KEEP_RESULT }));
  }
  try {
    const scoredBatch = batch.map(b => b ?? { premise: '.', claim: '.' });
    const inputs = await nli.tokenizer(scoredBatch.map(b => b.premise), {
      text_pair: scoredBatch.map(b => b.claim),
      padding: true,
      truncation: true,
      max_length: 512,
    });
    const { logits } = await nli.model(inputs);
    return decodeNliLogits(batch, logits.data as Float32Array, logits.dims[1], indices);
  } catch (err) {
    console.warn('NLI batch failed, resetting NLI model:', err);
    await resetModelPair('nli');
    return batch.map(() => ({ ...NLI_FALLBACK_RESULT }));
  }
}

async function classifyNli(pairs: NliPair[]): Promise<NliResult[]> {
  const results: NliResult[] = [];
  const nli = await getNliModel();
  const indices = resolveNliLabelIndices(nli.model.config?.id2label);
  const NLI_BATCH = 8;
  for (let i = 0; i < pairs.length; i += NLI_BATCH) {
    results.push(...(await scoreNliBatch(pairs.slice(i, i + NLI_BATCH), nli, indices)));
  }
  return results;
}

// ── Message pump ──

function handleInit(req: Extract<Req, { type: 'init' }>): void {
  if (env.backends?.onnx?.wasm) env.backends.onnx.wasm.wasmPaths = req.wasmPaths;
  env.allowLocalModels = false;
  if (req.device === 'wasm' || req.device === 'webgpu') embedDevice = req.device;
  // Warm the embedder + reranker in the background so the FIRST chat doesn't
  // pay the full model download/init on the hot path. Errors are swallowed
  // silently so offline startups do not spam the console before the user acts.
  Promise.all([
    getEmbedder().catch(() => {}),
    getReranker().catch(() => {}),
  ]).catch(() => {});
}

async function handleSetDevice(device: Device): Promise<void> {
  if ((device !== 'wasm' && device !== 'webgpu') || device === embedDevice) return;
  embedDevice = device;
  await resetEmbedder();               // rebuild on the new device next call
  getEmbedder().catch(() => {});       // warm it
}

async function dispatchInferenceRequest(
  req: Extract<Req, { id: number }>,
): Promise<Record<string, unknown> | null> {
  if (req.type === 'embed') return { embeddings: await generateEmbeddings(req.texts, req.kind) };
  if (req.type === 'rerank') return { scores: await rerank(req.query, req.passages) };
  if (req.type === 'nli') return { results: await classifyNli(req.pairs) };
  return null;
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const req = e.data;
  if (req.type === 'init') { handleInit(req); return; }
  if (req.type === 'set_device') { await handleSetDevice(req.device); return; }
  try {
    const payload = await dispatchInferenceRequest(req);
    if (payload) (self as any).postMessage({ id: req.id, ok: true, ...payload });
  } catch (err) {
    (self as any).postMessage({
      id: (req as any).id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
