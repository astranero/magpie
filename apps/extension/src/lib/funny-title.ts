// ─────────────────────────────────────────────
// A last-resort title for a capture with no usable one
// ─────────────────────────────────────────────
// Some pages give us nothing to title a capture with: a generic app name
// ("Google Gemini"), an empty <title>, or a whole paragraph a site wrapped in a
// heading tag (a runaway that would otherwise become a giant, ugly title). When
// there is genuinely no real title to use, a crisp fallback title beats a wall
// of text or bare "Untitled".
//
// This ONLY ever names a capture; it never replaces captured body content. No
// dependency and no network — safe under the extension CSP.

const FALLBACK_TITLES = [
  'Untitled Field Note',
  'Captured Reference',
  'Research Clipping',
  'Saved Web Excerpt',
  'Unlabelled Source',
  'Working Note',
  'Reading Excerpt',
  'Web Snapshot',
  'Archived Page Note',
  'Brief Capture',
  'Source Fragment',
  'Collected Passage',
];

/**
 * Does this title need replacing with a fallback? True when it is empty,
 * suspiciously short, or so long it is really a paragraph (a runaway heading).
 * A caller that also has a generic-title check should OR this with that.
 */
export function titleIsUnusable(title: string, maxLen = 120): boolean {
  const t = (title || '').trim();
  return t.length < 3 || t.length > maxLen;
}

/**
 * A crisp deterministic fallback title. `seed` (e.g. the page URL) makes the
 * choice stable for a given page across re-runs without needing Math.random.
 */
export function funnyCaptureTitle(seed?: string): string {
  let idx: number;
  if (seed && seed.length > 0) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
    idx = Math.abs(h) % FALLBACK_TITLES.length;
  } else {
    idx = Math.floor(Math.random() * FALLBACK_TITLES.length);
  }
  return FALLBACK_TITLES[idx];
}
