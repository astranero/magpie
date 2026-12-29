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
let embedderEpoch = 0;

async function loadEmbedderForEpoch(epoch: number, requestedDevice: Device): Promise<any> {
  let loaded: any;
  let actualDevice: Device = requestedDevice;
  try {
    loaded = await pipeline('feature-extraction', EMBED_MODEL_ID, { device: requestedDevice });
  } catch (e) {
    if (requestedDevice !== 'wasm' && epoch === embedderEpoch) {
      console.warn('[worker] embedder init failed, falling back to wasm:', requestedDevice, e);
      actualDevice = 'wasm';
      loaded = await pipeline('feature-extraction', EMBED_MODEL_ID, { device: 'wasm' });
    } else {
      throw e;
    }
  }
  if (epoch !== embedderEpoch) {
    await disposeModel(loaded);
    throw new Error('Embedder load superseded');
  }
  embedDevice = actualDevice;
  embedder = loaded;
  return loaded;
}

async function getEmbedder() {
  if (embedder) return embedder;
  if (!embedderPromise) {
    const epoch = embedderEpoch;
    const requestedDevice = embedDevice;
    const loadPromise = loadEmbedderForEpoch(epoch, requestedDevice).catch((e) => {
      if (embedderPromise === loadPromise) embedderPromise = null;
      throw e;
    });
    embedderPromise = loadPromise;
  }
  return embedderPromise;
}

// A std::bad_alloc from OrtRun leaves the WASM heap/session wedged — every
// subsequent call fails too. Tear the pipeline down so the next getEmbedder()
// rebuilds a fresh session on a clean heap instead of limping.
async function resetEmbedder(): Promise<void> {
  embedderEpoch++;
  const prev = embedder;
  embedder = null;
  embedderPromise = null;
  await disposeModel(prev);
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
let rerankerEpoch = 0;
const RERANK_MODEL_PRIMARY = 'onnx-community/bge-reranker-v2-m3-ONNX';
const RERANK_MODEL_FALLBACK = 'Xenova/ms-marco-MiniLM-L-6-v2';

async function loadRerankerForEpoch(epoch: number): Promise<{ tokenizer: any; model: any }> {
  let tok: any;
  let mod: any;
  try {
    tok = await AutoTokenizer.from_pretrained(RERANK_MODEL_PRIMARY);
    mod = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL_PRIMARY);
  } catch (e) {
    if (epoch !== rerankerEpoch) throw e;
    console.warn('[worker] primary reranker load failed, falling back:', RERANK_MODEL_PRIMARY, RERANK_MODEL_FALLBACK, e);
    tok = await AutoTokenizer.from_pretrained(RERANK_MODEL_FALLBACK);
    mod = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL_FALLBACK);
  }
  if (epoch !== rerankerEpoch) {
    await disposeModel(mod);
    throw new Error('Reranker load superseded');
  }
  tokenizer = tok;
  rerankerModel = mod;
  return { tokenizer: tok, model: mod };
}

async function getReranker() {
  if (tokenizer && rerankerModel) return { tokenizer, model: rerankerModel };
  if (!rerankerPromise) {
    const epoch = rerankerEpoch;
    const loadPromise = loadRerankerForEpoch(epoch).catch((e) => {
      if (rerankerPromise === loadPromise) rerankerPromise = null;
      throw e;
    });
    rerankerPromise = loadPromise;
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
    rerankerEpoch++;
    const prevModel = rerankerModel;
    tokenizer = null;
    rerankerModel = null;
    rerankerPromise = null;
    await disposeModel(prevModel);
  } else {
    nliEpoch++;
    const prevModel = nliModel;
    nliTokenizer = null;
    nliModel = null;
    nliPromise = null;
    await disposeModel(prevModel);
  }
}

async function scoreRerankBatch(
  query: string,
  batch: string[],
  tok: any,
  model: any,
): Promise<number[]> {
  try {
    const inputs = await tok(Array(batch.length).fill(query), {
      text_pair: batch,
      padding: true,
      truncation: true,
      max_length: RERANK_MAX_LENGTH,   // force truncation even if model_max_length is the sentinel
    });
    const { logits } = await model(inputs);
    const data = logits.data as Float32Array;
    const batchScores: number[] = [];
    for (let j = 0; j < batch.length; j++) batchScores.push(data[j]);
    return batchScores;
  } catch (err) {
    // A batch OOM wedges the session — rebuild before continuing so the rest
    // of the run doesn't fail on a poisoned heap. Neutral score for this batch.
    console.warn('Rerank batch failed, resetting reranker:', err);
    await resetModelPair('rerank');
    return Array(batch.length).fill(0);
  }
}

async function rerank(query: string, passages: string[]): Promise<number[]> {
  if (passages.length === 0) return [];
  const scores: number[] = [];
  for (let i = 0; i < passages.length; i += RERANK_BATCH) {
    const batch = passages.slice(i, i + RERANK_BATCH)
      .map(p => (p.length > MAX_RERANK_CHARS ? p.slice(0, MAX_RERANK_CHARS) : p));
    // Resolve per batch OUTSIDE scoreRerankBatch's try/catch so a model-load
    // failure propagates loudly (ok: false, no per-batch download retries or
    // fabricated 0 logits), while a runtime OOM reset rebuilds cleanly for the
    // next batch.
    const { tokenizer: tok, model } = await getReranker();
    scores.push(...(await scoreRerankBatch(query, batch, tok, model)));
  }
  return scores;
}

// ── Natural Language Inference (NLI) ──

let nliTokenizer: any = null;
let nliModel: any = null;
let nliPromise: Promise<{ tokenizer: any; model: any }> | null = null;
let nliEpoch = 0;

async function loadNliForEpoch(epoch: number): Promise<{ tokenizer: any; model: any }> {
  const modelId = 'Xenova/nli-deberta-v3-small';
  const tok = await AutoTokenizer.from_pretrained(modelId);
  const mod = await AutoModelForSequenceClassification.from_pretrained(modelId);
  if (epoch !== nliEpoch) {
    await disposeModel(mod);
    throw new Error('NLI model load superseded');
  }
  nliTokenizer = tok;
  nliModel = mod;
  return { tokenizer: tok, model: mod };
}

async function getNliModel() {
  if (nliTokenizer && nliModel) return { tokenizer: nliTokenizer, model: nliModel };
  if (!nliPromise) {
    const epoch = nliEpoch;
    const loadPromise = loadNliForEpoch(epoch).catch((e) => {
      if (nliPromise === loadPromise) nliPromise = null;
      throw e;
    });
    nliPromise = loadPromise;
  }
  return nliPromise;
}

async function scoreNliBatch(
  batch: Array<NliPair | null>,
  nli: { tokenizer: any; model: any },
  indices: NliLabelIndices,
): Promise<NliResult[]> {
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
  if (pairs.length === 0) return [];
  const results: NliResult[] = [];
  const NLI_BATCH = 8;
  for (let i = 0; i < pairs.length; i += NLI_BATCH) {
    // Non-Latin pairs: keep (neutral) instead of letting an English-only model
    // hallucinate contradiction/entailment verdicts.
    const batch = pairs.slice(i, i + NLI_BATCH).map(p => (isNonLatinPair(p) ? null : p));
    if (batch.every(b => b === null)) {
      results.push(...batch.map(() => ({ ...NLI_KEEP_RESULT })));
      continue;
    }
    // Resolve per batch (outside scoreNliBatch's try/catch) so a reset on a
    // failed batch rebuilds a fresh model for the next batch while an initial
    // model-load failure still propagates loudly.
    const nli = await getNliModel();
    const indices = resolveNliLabelIndices(nli.model.config?.id2label);
    results.push(...(await scoreNliBatch(batch, nli, indices)));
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

// Serialize worker messages through one promise queue so device switches and
// overlapping inference calls (e.g. after a caller-side timeout) never race on
// ONNX sessions or dispose a model while another call is using it.
let messageQueue: Promise<void> = Promise.resolve();

async function processWorkerMessage(req: Req): Promise<void> {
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
}

self.onmessage = (e: MessageEvent<Req>) => {
  const req = e.data;
  messageQueue = messageQueue.then(() => processWorkerMessage(req)).catch(() => {});
};
