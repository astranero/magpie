// ─────────────────────────────────────────────
// Build/pipeline log highlights (pure)
// ─────────────────────────────────────────────
// Detects log/debug pages and extracts error/warning lines with context.

const AZURE_MARKER_RE = /##\[(?:error|warning|section|command|debug)\]|::(?:error|warning|group)[ :,]/;
const TIMESTAMP_LINE_RE = /^\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const GENERIC_LOG_RE = /\b(exit code \d+|exit status \d+|npm ERR!|Traceback \(most recent call last\)|FAILED|BUILD FAILED|fatal error|##vso\[|section_(?:start|end):\d+|\[Pipeline\]|Exited with code)/i;
const TEST_FAILURE_RE = /\b(FAIL|PASS|Tests:|Test Suites:|×|✓|✗|✖|expected|received|toBe|toEqual|AssertionError|assert\b|--- FAIL:)/i;

const CRASH_MARKER_RE = new RegExp([
  'Traceback \\(most recent call last\\)',
  "thread '[^']*' panicked",
  'RUST_BACKTRACE',
  'panic: ',
  'goroutine \\d+ \\[',
  'Exception in thread "',
  'Unhandled exception',
  'Uncaught (?:Type|Reference|Range|Syntax)?Error',
  '(?:Type|Reference|Range|Syntax)Error: ',
  'Segmentation fault',
  '\\(core dumped\\)',
  'segfault at ',
  'Out of memory: Killed process',
  'oom-killer|oom_reaper',
  'Call Trace:',
  'Unchecked runtime\\.lastError',
  'npm ERR!',
  '##\\[error\\]',
  '::error[ :,]',
  'ERROR: Job failed',
  'Finished: FAILURE',
  'BUILD FAILED',
  'command not found',
  'Exited with code',
  'executor failed running',
  'did not complete successfully',
  'Process completed with exit code [1-9]',
  'exit status [1-9]',
  'CrashLoopBackOff',
  'Back-off restarting failed container',
  'FailedScheduling',
  'status=[1-9]\\d*/FAILURE',
  'Failed to start ',
  'EADDRINUSE|ECONNREFUSED|ELIFECYCLE|ENOENT',
].join('|'));

const STACK_LINE_RE = new RegExp([
  '^\\s+at .+\\(.*:\\d+(?::\\d+)?\\)\\s*$',
  '^\\s+at .+:\\d+:\\d+\\s*$',
  '^\\s+at .+ in .+:line \\d+',
  '^\\s*File "[^"]+", line \\d+',
  '^\\s*\\S+\\.go:\\d+ \\+0x',
].join('|'));

const ERROR_KEYWORD_RE = /\b(error|failed|failure|exception|crash|timeout|uncaught)\b/i;

function sampleForScan(text: string): { lines: string[]; sampled: boolean } {
  const lines = text.split('\n');
  const HEAD = 500;
  const TAIL = 200;
  if (lines.length <= HEAD + TAIL) return { lines, sampled: false };
  return { lines: [...lines.slice(0, HEAD), ...lines.slice(-TAIL)], sampled: true };
}

/** True when the text reads like a CI/build/terminal log, not an article. */
export function looksLikeBuildLog(text: string): boolean {
  const t = text || '';
  if (t.length < 200) return false;
  if (AZURE_MARKER_RE.test(t)) return true;

  const { lines } = sampleForScan(t);
  let timestamped = 0;
  const cap = Math.min(lines.length, 400);
  for (let i = 0; i < cap; i++) if (TIMESTAMP_LINE_RE.test(lines[i])) timestamped++;
  if (timestamped >= Math.max(10, cap * 0.3)) return true;

  return GENERIC_LOG_RE.test(t) && /\b(error|failed|failure)\b/i.test(t);
}

interface DebugSignalCounts {
  stackLines: number;
  testLines: number;
  errorLines: number;
  tableRows: number;
}

function countDebugSignals(lines: string[]): DebugSignalCounts {
  const counts: DebugSignalCounts = { stackLines: 0, testLines: 0, errorLines: 0, tableRows: 0 };
  for (const l of lines) {
    if (STACK_LINE_RE.test(l) && ++counts.stackLines >= 2) return counts;
    if (TEST_FAILURE_RE.test(l)) counts.testLines++;
    if (ERROR_KEYWORD_RE.test(l)) counts.errorLines++;
    if (l.charCodeAt(0) === 124 && /^\|.*\|.*\|/.test(l)) counts.tableRows++;
  }
  return counts;
}

function exceedsDebugThresholds(c: DebugSignalCounts, totalLines: number): boolean {
  if (c.stackLines >= 2) return true;
  if (c.testLines >= 3 && c.testLines >= totalLines * 0.05) return true;
  if (c.errorLines >= Math.max(5, totalLines * 0.1)) return true;
  return c.tableRows >= 10 && (c.testLines > 0 || c.errorLines > 0);
}

/**
 * Detect if a page is a "debuggable" page — CI logs, test failures, error
 * reports, crash dumps, or any page with stack traces.
 */
export function looksLikeDebugPage(text: string): boolean {
  const t = text || '';
  if (t.length < 200) return false;
  if (CRASH_MARKER_RE.test(t) || looksLikeBuildLog(t)) return true;

  const { lines } = sampleForScan(t);
  const counts = countDebugSignals(lines);
  return exceedsDebugThresholds(counts, lines.length);
}

const ERROR_LINE_RE = /##\[error\]|\berror\b[:\s]|npm ERR!|\bfatal\b|\bFAILED\b|\bfailure\b|exception\b|traceback|exit code [1-9]|✗|✖/i;
const WARNING_LINE_RE = /##\[warning\]|\bwarn(?:ing)?\b[:\s]/i;

export interface LogHighlights {
  highlights: string;
  errorCount: number;
  warningCount: number;
  truncated: boolean;
}

function collectMatchIndices(lines: string[]): { errorIdx: number[]; warnIdx: number[] } {
  const errorIdx: number[] = [];
  const warnIdx: number[] = [];
  lines.forEach((l, i) => {
    if (ERROR_LINE_RE.test(l)) errorIdx.push(i);
    else if (WARNING_LINE_RE.test(l)) warnIdx.push(i);
  });
  return { errorIdx, warnIdx };
}

function collectContextWindow(lineCount: number, center: number, contextLines: number): number[] {
  const start = Math.max(0, center - contextLines);
  const end = Math.min(lineCount - 1, center + contextLines);
  const block: number[] = [];
  for (let j = start; j <= end; j++) block.push(j);
  return block;
}

interface BlockState {
  used: number;
  overrides: Map<number, string>;
}

function addOversizedSlice(
  lines: string[],
  idx: number,
  budget: number,
  include: Set<number>,
  state: BlockState
): void {
  const remaining = budget - state.used;
  if (remaining <= 0 || include.has(idx)) return;
  const clipped = remaining > 1 ? lines[idx].slice(0, remaining - 1) + '…' : lines[idx].slice(0, 1);
  state.overrides.set(idx, clipped);
  include.add(idx);
  state.used = budget;
}

function tryAddLineOnly(
  lines: string[],
  idx: number,
  budget: number,
  include: Set<number>,
  state: BlockState,
  oversized: number[]
): void {
  const selfCost = include.has(idx) ? 0 : lines[idx].length + 1;
  if (selfCost > 0 && state.used + selfCost <= budget) {
    include.add(idx);
    state.used += selfCost;
  } else if (selfCost > budget) {
    oversized.push(idx);
  }
}

function addContextBlocks(
  lines: string[],
  indices: number[],
  contextLines: number,
  budget: number,
  include: Set<number>,
  state: BlockState
): boolean {
  let truncated = false;
  const oversized: number[] = [];

  for (const i of indices) {
    const block = collectContextWindow(lines.length, i, contextLines);
    const cost = block.reduce((n, j) => (include.has(j) ? n : n + lines[j].length + 1), 0);
    if (state.used + cost <= budget) {
      block.forEach(j => include.add(j));
      state.used += cost;
      continue;
    }
    truncated = true;
    if (cost <= budget) break;
    tryAddLineOnly(lines, i, budget, include, state, oversized);
  }

  if (oversized.length > 0 && state.used < budget) {
    addOversizedSlice(lines, oversized[0], budget, include, state);
  }
  return truncated;
}

function formatHighlightBlocks(
  lines: string[],
  include: Set<number>,
  overrides: Map<number, string>,
  truncated: boolean
): string {
  const sorted = [...include].sort((a, b) => a - b);
  let out = '';
  let last = -2;
  for (const i of sorted) {
    if (last >= 0 && i > last + 1) out += '\n[…]\n';
    out += (overrides.get(i) ?? lines[i]) + '\n';
    last = i;
  }
  if (truncated) out += '\n[… more matches beyond the highlight budget]';
  return out.trim();
}

/**
 * Extract error/warning lines with ±context lines, merged into blocks and
 * capped by budget. Errors are collected first so warnings never crowd them out.
 */
export function extractLogHighlights(text: string, contextLines = 2, budget = 4_000): LogHighlights {
  const lines = (text || '').split('\n');
  const { errorIdx, warnIdx } = collectMatchIndices(lines);

  if (errorIdx.length === 0 && warnIdx.length === 0) {
    return { highlights: '', errorCount: 0, warningCount: 0, truncated: false };
  }

  const include = new Set<number>();
  const state: BlockState = { used: 0, overrides: new Map() };
  const errTrunc = addContextBlocks(lines, errorIdx, contextLines, budget, include, state);
  const warnTrunc = addContextBlocks(lines, warnIdx, contextLines, budget, include, state);
  const truncated = errTrunc || warnTrunc;

  return {
    highlights: include.size > 0 ? formatHighlightBlocks(lines, include, state.overrides, truncated) : '',
    errorCount: errorIdx.length,
    warningCount: warnIdx.length,
    truncated,
  };
}
