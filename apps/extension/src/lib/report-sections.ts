// ─────────────────────────────────────────────
// Report section split/join + citation accounting (pure)
// ─────────────────────────────────────────────
// A whole-report rewrite is how citations get lost: the reviser is told to
// "expand and restructure", and an LLM restructuring 3000 words drops most
// inline [anchor] markers even when told to keep them. Splitting the report
// lets a revision touch ONLY the section the auditor flagged and leave every
// other section byte-identical — citations included.
//
// Pure and dependency-free so the invariants are unit-testable.

export interface ReportSection {
  /** The heading line verbatim, including its `## ` prefix. */
  heading: string;
  /** Everything between this heading and the next one. */
  body: string;
  /** Present when a bodyless section had a single blank line after its heading. */
  hasBody?: boolean;
}

export interface SplitReport {
  /** Text before the first `##` heading (exec overview) — never revised. */
  preamble: string;
  sections: ReportSection[];
}

/** Inline chunk-anchor citation, raw `[d3ab01.s1.p2]` or linkified `(#cite:…)`. */
const CITATION_RE = /\[[a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?\]|\(#cite:[a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?\)/gi;

/** How many chunk citations a piece of report text carries. */
export function countCitations(text: string): number {
  return (text || '').match(CITATION_RE)?.length ?? 0;
}

interface FenceState {
  char: '`' | '~';
  len: number;
}

function updateFenceState(line: string, fence: FenceState | null): FenceState | null {
  if (!fence) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    const char = m[1][0] as '`' | '~';
    // Inline backtick spans on one line (```code```) do not open a fenced block.
    if (char === '`' && m[2].includes('`')) return null;
    return { char, len: m[1].length };
  }
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  if (m && m[1][0] === fence.char && m[1].length >= fence.len) return null;
  return fence;
}

function buildSection(heading: string, bodyLines: string[]): ReportSection {
  const body = bodyLines.join('\n');
  if (bodyLines.length > 0 && body === '') {
    return { heading, body, hasBody: true };
  }
  return { heading, body };
}

/**
 * Split a report on its `##` headings. `###` and deeper stay inside their
 * parent section's body — only top-level sections are independently revisable.
 * Headings inside fenced code blocks (``` or ~~~) are ignored.
 */
export function splitReportSections(text: string): SplitReport {
  const lines = (text || '').split('\n');
  const preambleLines: string[] = [];
  const sections: ReportSection[] = [];
  let currentHeading: string | null = null;
  let currentBodyLines: string[] = [];
  let fence: FenceState | null = null;

  for (const line of lines) {
    fence = updateFenceState(line, fence);
    // `## Heading` outside fenced code blocks, but not `### Heading`
    if (!fence && /^##[^#]/.test(line)) {
      if (currentHeading !== null) sections.push(buildSection(currentHeading, currentBodyLines));
      currentHeading = line;
      currentBodyLines = [];
    } else if (currentHeading !== null) {
      currentBodyLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (currentHeading !== null) sections.push(buildSection(currentHeading, currentBodyLines));
  const preamble = sections.length > 0 && preambleLines.length > 0
    ? `${preambleLines.join('\n')}\n`
    : preambleLines.join('\n');
  return { preamble, sections };
}

/** Inverse of splitReportSections — round-trips byte-identically. */
export function joinReportSections(preamble: string, sections: ReportSection[]): string {
  if (sections.length === 0) return preamble;
  const joined = sections
    .map(s => (s.body.length > 0 || s.hasBody ? `${s.heading}\n${s.body}` : s.heading))
    .join('\n');
  if (!preamble) return joined;
  return preamble.endsWith('\n') ? `${preamble}${joined}` : `${preamble}\n${joined}`;
}

/** Normalize a heading for comparison: drop `#`, punctuation, case, spacing. */
function normalizeHeading(s: string): string {
  return (s || '')
    .normalize('NFC')
    .replace(/^#+\s*/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Does an auditor's `flaggedSections` entry refer to this heading? The auditor
 * writes free text ("the Trade-offs section", "Trade-offs"), so match on
 * containment either way rather than equality — but require a real overlap so
 * a one-word flag can't sweep the whole report.
 */
export function sectionMatchesFlag(heading: string, flag: string): boolean {
  const h = normalizeHeading(heading);
  const f = normalizeHeading(flag);
  if (!h || !f) return false;
  if (h === f) return true;
  // Containment, but only when the shorter side carries enough signal to be
  // specific — "the" or "and" must never match every section.
  const shorter = h.length <= f.length ? h : f;
  if (shorter.length < 4) return false;
  return h.includes(f) || f.includes(h);
}

/**
 * Accept a revised section only if it didn't gut the citations. An LLM
 * rewrite that keeps the prose but drops the evidence is worse than the
 * original — this is the exact failure that produced link-free reports.
 * Losing a citation or two while restructuring is normal; losing most is not.
 */
export function revisionKeptCitations(originalBody: string, revisedBody: string): boolean {
  const before = countCitations(originalBody);
  if (before === 0) return true;              // nothing to lose
  return countCitations(revisedBody) >= Math.ceil(before / 2);
}
