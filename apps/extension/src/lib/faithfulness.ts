// ─────────────────────────────────────────────
// Faithfulness verifier — fast, local, model-reuse
// ─────────────────────────────────────────────
// Scores each (claim, cited-chunk) pair with the loaded ms-marco reranker
// (and optional NLI classifier) and drops unsupported [anchor] citations.

const ANCHOR_SRC = '\\[([a-z0-9]+(?:\\.[a-z0-9]+)+)\\]';
const anchorRe = () => new RegExp(ANCHOR_SRC, 'gi');

export interface FaithfulnessDeps {
  /** Reranker: score how well each evidence supports the claim (raw logit). */
  rerank: (claim: string, evidences: string[]) => Promise<number[]>;
  /** NLI classifier (optional). */
  classifyNli?: (pairs: { premise: string; claim: string }[]) => Promise<{ entailment: number, neutral: number, contradiction: number }[]>;
  /** Resolve an anchorId to its source chunk text (null if unknown). */
  getChunkText: (anchorId: string) => Promise<string | null>;
}

export interface FaithfulnessResult {
  text: string;      // synthesis with unsupported citations removed
  total: number;     // citations checked (that resolved to a chunk)
  verified: number;
  dropped: number;
}

interface AnchorOccurrence {
  anchor: string;
  start: number;
  end: number;
  claim: string;
}

interface NliCandidate {
  i: number;
  premise: string;
  claim: string;
}

/**
 * The claim prose immediately preceding an anchor: back to the previous sentence
 * boundary, with any other anchor markers stripped.
 */
export function claimBefore(text: string, pos: number): string {
  const upto = text.slice(Math.max(0, pos - 400), pos);
  const b = Math.max(
    upto.lastIndexOf('. '), upto.lastIndexOf('.\n'),
    upto.lastIndexOf('! '), upto.lastIndexOf('? '),
    upto.lastIndexOf('\n'), upto.lastIndexOf('; '),
    upto.lastIndexOf('。'), upto.lastIndexOf('！'), upto.lastIndexOf('？'),
  );
  return upto.slice(b + 1).replace(anchorRe(), '').replace(/\s+/g, ' ').trim();
}

function findAnchorOccurrences(synthesis: string): AnchorOccurrence[] {
  const re = anchorRe();
  const occ: AnchorOccurrence[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(synthesis)) !== null) {
    occ.push({ anchor: m[1], start: m.index, end: m.index + m[0].length, claim: claimBefore(synthesis, m.index) });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return occ;
}

function groupOccurrencesByClaim(occ: AnchorOccurrence[]): Map<string, number[]> {
  const byClaim = new Map<string, number[]>();
  for (let i = 0; i < occ.length; i++) {
    if (!occ[i].claim) continue;
    const arr = byClaim.get(occ[i].claim) ?? [];
    arr.push(i);
    byClaim.set(occ[i].claim, arr);
  }
  return byClaim;
}

async function resolveClaimChunks(
  idxs: number[],
  occ: AnchorOccurrence[],
  chunkCache: Map<string, string | null>,
  getChunkText: FaithfulnessDeps['getChunkText']
): Promise<Array<{ i: number; chunk: string }>> {
  const resolved: Array<{ i: number; chunk: string }> = [];
  for (const i of idxs) {
    const anchor = occ[i].anchor;
    if (!chunkCache.has(anchor)) {
      chunkCache.set(anchor, await getChunkText(anchor).catch(() => null));
    }
    const text = chunkCache.get(anchor);
    if (text) resolved.push({ i, chunk: text.slice(0, 1200) });
  }
  return resolved;
}

async function scoreClaimGroup(
  claim: string,
  resolved: Array<{ i: number; chunk: string }>,
  deps: FaithfulnessDeps,
  threshold: number,
  drop: Set<number>,
  nliPairs: NliCandidate[]
): Promise<void> {
  let scores: number[];
  try {
    scores = await deps.rerank(claim, resolved.map(r => r.chunk));
  } catch {
    return; // reranker hiccup — don't drop on a failed check
  }

  resolved.forEach((r, k) => {
    const rel = scores[k] ?? 0;
    if (rel < threshold) {
      drop.add(r.i);
    } else if (deps.classifyNli) {
      nliPairs.push({ i: r.i, premise: r.chunk, claim });
    }
  });
}

async function applyNliVerification(
  nliPairs: NliCandidate[],
  classifyNli: NonNullable<FaithfulnessDeps['classifyNli']>,
  drop: Set<number>
): Promise<void> {
  try {
    const nliResults = await classifyNli(nliPairs.map(p => ({ premise: p.premise, claim: p.claim })));
    nliPairs.forEach((p, k) => {
      const res = nliResults[k];
      if (!res) return;
      const entail = res.entailment ?? 0;
      const contradict = res.contradiction ?? 0;
      if (entail < 0.25 || contradict > 0.40) drop.add(p.i);
    });
  } catch (e) {
    console.warn('[Faithfulness] NLI verification failed:', e);
  }
}

function spliceDroppedAnchor(before: string, after: string): string {
  const lineStart = before.lastIndexOf('\n') + 1;
  const hasContentOnLine = /[^\t ]/.test(before.slice(lineStart));
  const endsWithSpace = /[ \t]$/.test(before);
  const startsWithSpace = /^[ \t]/.test(after);

  if (endsWithSpace && startsWithSpace) {
    if (!hasContentOnLine) return before + after.replace(/^[ \t]+/, '');
    const right = /^[ \t]+(?=\r?\n|$)/.test(after) ? after : after.replace(/^[ \t]+/, ' ');
    return before.replace(/[ \t]+$/, '') + right;
  }
  if (endsWithSpace && hasContentOnLine && (/^[.,;:!?]/.test(after) || /^(?:\r?\n|$)/.test(after))) {
    return before.replace(/[ \t]+$/, '') + after;
  }
  return before + after;
}

function stripDroppedAnchors(synthesis: string, occ: AnchorOccurrence[], drop: Set<number>): string {
  const removals = [...drop].map(i => occ[i]).sort((a, b) => b.start - a.start);
  let text = synthesis;
  for (const o of removals) {
    text = spliceDroppedAnchor(text.slice(0, o.start), text.slice(o.end));
  }
  return text;
}

export async function verifyFaithfulness(
  synthesis: string,
  deps: FaithfulnessDeps,
  threshold = -2,
): Promise<FaithfulnessResult> {
  const occ = findAnchorOccurrences(synthesis);
  if (occ.length === 0) return { text: synthesis, total: 0, verified: 0, dropped: 0 };

  const chunkCache = new Map<string, string | null>();
  const byClaim = groupOccurrencesByClaim(occ);
  const drop = new Set<number>();
  const nliPairs: NliCandidate[] = [];
  let total = 0;

  for (const [claim, idxs] of byClaim) {
    const resolved = await resolveClaimChunks(idxs, occ, chunkCache, deps.getChunkText);
    if (resolved.length === 0) continue;
    total += resolved.length;
    await scoreClaimGroup(claim, resolved, deps, threshold, drop, nliPairs);
  }

  if (deps.classifyNli && nliPairs.length > 0) {
    await applyNliVerification(nliPairs, deps.classifyNli, drop);
  }

  if (drop.size === 0) return { text: synthesis, total, verified: total, dropped: 0 };
  const text = stripDroppedAnchors(synthesis, occ, drop);
  return { text, total, verified: total - drop.size, dropped: drop.size };
}
