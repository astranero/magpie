// ─────────────────────────────────────────────
// Reasoning-model output — separating thought from answer
// ─────────────────────────────────────────────
// Reasoning models (DeepSeek-R1 and friends) emit a chain of thought before the
// answer either via a separate SSE field (`delta.reasoning_content` / `delta.reasoning`)
// or inline in `delta.content` wrapped in `<think>…</think>`.

/** Tag pairs seen in the wild. Checked in order; the first opener wins. */
const TAG_PAIRS: Array<[open: string, close: string]> = [
  ['<think>', '</think>'],
  ['<thinking>', '</thinking>'],
];

/** The longest opening/closing tag we recognise — how much tail we must hold. */
const MAX_TAG = Math.max(...TAG_PAIRS.flat().map(t => t.length));

export interface ThinkSplit {
  /** Text belonging to the answer — safe to show and to persist. */
  answer: string;
  /** Text belonging to the chain of thought — shown live, never persisted. */
  reasoning: string;
}

interface SplitterState {
  inside: boolean;
  closer: string;
  /** Text held back because it could still turn out to be a tag prefix. */
  pending: string;
}

function isTagPrefix(s: string, tag: string): boolean {
  return tag.startsWith(s) && s.length < tag.length;
}

function couldBecomeTag(s: string, inside: boolean, closer: string): boolean {
  if (!s) return false;
  if (inside) return isTagPrefix(s, closer);
  return TAG_PAIRS.some(([open]) => isTagPrefix(s, open));
}

function findEarliestOpener(buf: string): { at: number; pair: [string, string] } | null {
  let at = -1;
  let pair: [string, string] | null = null;
  for (const p of TAG_PAIRS) {
    const i = buf.indexOf(p[0]);
    if (i !== -1 && (at === -1 || i < at)) {
      at = i;
      pair = p;
    }
  }
  return pair ? { at, pair } : null;
}

function computeHoldLength(buf: string, inside: boolean, closer: string): number {
  for (let n = Math.min(MAX_TAG, buf.length); n > 0; n--) {
    if (couldBecomeTag(buf.slice(buf.length - n), inside, closer)) return n;
  }
  return 0;
}

function consumeCompleteTags(
  initialBuf: string,
  state: SplitterState
): { buf: string; answer: string; reasoning: string } {
  let buf = initialBuf;
  let answer = '';
  let reasoning = '';

  while (buf) {
    if (!state.inside) {
      const found = findEarliestOpener(buf);
      if (!found) break;
      answer += buf.slice(0, found.at);
      buf = buf.slice(found.at + found.pair[0].length);
      state.inside = true;
      state.closer = found.pair[1];
    } else {
      const at = buf.indexOf(state.closer);
      if (at === -1) break;
      reasoning += buf.slice(0, at);
      buf = buf.slice(at + state.closer.length);
      state.inside = false;
      state.closer = '';
    }
  }
  return { buf, answer, reasoning };
}

function pushDelta(state: SplitterState, delta: string): ThinkSplit {
  const combined = state.pending + delta;
  state.pending = '';
  const step = consumeCompleteTags(combined, state);

  let tail = step.buf;
  const hold = computeHoldLength(tail, state.inside, state.closer);
  if (hold) {
    state.pending = tail.slice(tail.length - hold);
    tail = tail.slice(0, tail.length - hold);
  }
  const answer = state.inside ? step.answer : step.answer + tail;
  const reasoning = state.inside ? step.reasoning + tail : step.reasoning;
  return { answer, reasoning };
}

function flushState(state: SplitterState): ThinkSplit {
  const rest = state.pending;
  state.pending = '';
  if (!rest) return { answer: '', reasoning: '' };
  return state.inside ? { answer: '', reasoning: rest } : { answer: rest, reasoning: '' };
}

/**
 * Streaming-safe `<think>` splitter.
 * Feed every `content` delta in order via `push()`; call `flush()` at end of stream.
 */
export function createThinkSplitter() {
  const state: SplitterState = { inside: false, closer: '', pending: '' };
  return {
    push: (delta: string): ThinkSplit => pushDelta(state, delta),
    flush: (): ThinkSplit => flushState(state),
    get isInsideThink() { return state.inside; },
  };
}

/**
 * The reasoning text carried by one SSE delta, whichever field the provider uses.
 */
export function reasoningFromDelta(delta: unknown): string {
  if (!delta || typeof delta !== 'object') return '';
  const d = delta as Record<string, unknown>;
  const v = d.reasoning_content ?? d.reasoning;
  return typeof v === 'string' ? v : '';
}

/**
 * Last non-empty line of a reasoning trace, clipped for the live status line.
 */
export function reasoningTail(reasoning: string, maxChars = 120): string {
  const lines = reasoning.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  return last.length > maxChars ? '…' + last.slice(-(maxChars - 1)) : last;
}
