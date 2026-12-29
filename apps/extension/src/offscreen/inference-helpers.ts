// ─────────────────────────────────────────────
// Pure tensor/math/NLI helpers for inference.worker.ts
// ─────────────────────────────────────────────

export interface NliPair {
  premise: string;
  claim: string;
}

export interface NliResult {
  entailment: number;
  neutral: number;
  contradiction: number;
}

export interface NliLabelIndices {
  entailment: number;
  neutral: number;
  contradiction: number;
}

export const MAX_EMBED_CHARS = 1000;
export const NLI_KEEP_RESULT: NliResult = { entailment: 1, neutral: 0, contradiction: 0 };
export const NLI_FALLBACK_RESULT: NliResult = { entailment: 0.33, neutral: 0.34, contradiction: 0.33 };

// The NLI model is English (MNLI). On non-Latin scripts its verdicts are
// near-random and the faithfulness check then drops VALID citations — so
// for those pairs we return a neutral "keep" instead of guessing.
const NON_LATIN_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿؀-ۿݐ-ݿЀ-ӿ가-힯]/;

export const capEmbedText = (t: string): string =>
  (t.length > MAX_EMBED_CHARS ? t.slice(0, MAX_EMBED_CHARS) : t);

export async function disposeModel(model: any): Promise<void> {
  try { await model?.dispose?.(); } catch { /* best-effort */ }
}

function validateEmbeddingShape(
  dataLength: number,
  batchSize: number,
  dim: number,
  dims?: number[],
): void {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`Invalid batch size: ${batchSize}`);
  }
  if (dims && dims.length > 2) {
    throw new Error(`Unexpected unpooled embedding rank: dims=[${dims.join(', ')}]`);
  }
  if (!Number.isInteger(dim) || dim <= 0 || dim > 1024) {
    throw new Error(`Invalid embedding dimension: ${dim}`);
  }
  const expectedDataLength = batchSize * dim;
  if (dataLength !== expectedDataLength) {
    throw new Error(`Data length mismatch: got ${dataLength}, expected ${expectedDataLength}`);
  }
}

export function sliceBatchEmbeddings(
  output: { data: unknown; dims?: number[] },
  batchSize: number,
): number[][] {
  const data = output.data as Float32Array;
  const dim = output.dims?.[1] ?? (data.length / batchSize);
  validateEmbeddingShape(data.length, batchSize, dim, output.dims);

  const embeddings: number[][] = [];
  for (let i = 0; i < batchSize; i++) {
    const start = i * dim;
    const end = start + dim;
    if (start >= data.length || end > data.length) {
      throw new Error(`Index out of bounds: start=${start}, end=${end}, length=${data.length}`);
    }
    embeddings.push(Array.from(data.slice(start, end)));
  }
  return embeddings;
}

export function softmax(logits: number[]): number[] {
  const max = Math.max(...logits);
  const exps = logits.map(x => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map(x => x / sum);
}

/**
 * Resolve the label mapping from model config. Fallback order matches the
 * canonical nli-deberta-v3 config: [contradiction, neutral, entailment].
 * (The previous default [entailment, neutral, contradiction] silently
 * INVERTED the check whenever id2label was absent.)
 */
export function resolveNliLabelIndices(id2label: Record<string, unknown> | undefined): NliLabelIndices {
  const indices: NliLabelIndices = { entailment: 2, neutral: 1, contradiction: 0 };
  for (const [id, label] of Object.entries(id2label || {})) {
    const l = String(label).toLowerCase();
    const idx = parseInt(id, 10);
    if (l.startsWith('entail')) indices.entailment = idx;
    else if (l.startsWith('contradict')) indices.contradiction = idx;
    else if (l.startsWith('neutral')) indices.neutral = idx;
  }
  return indices;
}

export function isNonLatinPair(pair: NliPair): boolean {
  return NON_LATIN_RE.test(pair.premise) || NON_LATIN_RE.test(pair.claim);
}

export function decodeNliLogits(
  batch: Array<NliPair | null>,
  data: Float32Array,
  numLabels: number,
  indices: NliLabelIndices,
): NliResult[] {
  return batch.map((item, j) => {
    if (item === null) return { ...NLI_KEEP_RESULT };
    const start = j * numLabels;
    const probs = softmax(Array.from(data.slice(start, start + numLabels)));
    return {
      entailment: probs[indices.entailment] ?? 0,
      neutral: probs[indices.neutral] ?? 0,
      contradiction: probs[indices.contradiction] ?? 0,
    };
  });
}
