// ─────────────────────────────────────────────
// HTML → Markdown extractor — runs in a dedicated Worker isolate
// ─────────────────────────────────────────────
// Moved OFF the offscreen MAIN thread. DOMParser + Readability + Turndown build a
// full DOM per page (~40-90 MB); doing it inline on the main thread let that
// isolate's heap climb to its per-isolate V8 cap and OOM-crash the whole renderer
// (measured: heapMB 625→2569 across one stage). A Worker is a SEPARATE isolate with
// its OWN cap, so the parse heap here never touches the main thread — and the
// offscreen recycles this worker every N parses (terminate + respawn) to reset it,
// which is cheap (no model to reload, unlike the inference worker).
//
// linkedom provides a pure-JS DOM that works in a worker (there is no browser
// `document` here), so the exact Readability + Turndown logic that used to run on
// the main thread runs unchanged. Pure JS, no eval/wasm → fine under the offscreen
// CSP (`script-src 'self' 'wasm-unsafe-eval'`).

// FIRST: install linkedom DOM globals (window/document/DOMParser/…) so the two
// libs below bind to them at module-eval time. Import order is load order — this
// side-effect import MUST stay above readability/turndown, else they capture an
// undefined `document` and every parse throws "document is not defined".
import './worker-dom-globals';
import { DOMParser } from 'linkedom';
import { Readability } from '@mozilla/readability';
import {
  salvageSpecs,
  readJsonLdBlocks,
  fromJsonLdDescription,
  fromDomDescription,
  dedupeRows,
  rowsToMarkdown,
  type SpecRow,
} from '../lib/spec-salvage';
import { approxPageText, demoteRunawayHeadings, sanitizeCaptureDom } from '../lib/extraction-quality';
import {
  applyCoverageFallback,
  countWords,
  createTurndownService,
  normalizeExtractedMarkdown,
  resolveExtractedTitle,
} from '../lib/html-extract';

interface ParseReq { type: 'parse'; id: number; html: string; url: string }

const MAX_PRE_SALVAGE_ROWS = 500;
const MAX_SALVAGED_ROWS = 80;
const MIN_SALVAGED_DESC = 200;
const MAX_SALVAGED_DESC = 4000;

function stripScriptNodes(doc: any): void {
  for (const el of Array.from(doc?.querySelectorAll?.('script') || []) as any[]) {
    try { el.remove?.(); } catch { /* ignore detached node */ }
  }
}

function parseDetailRowsFromMarkdown(md: string): SpecRow[] {
  const marker = '## Details\n\n| | |\n| --- | --- |\n';
  const start = md.indexOf(marker);
  if (start === -1) return [];
  const rows: SpecRow[] = [];
  for (const line of md.slice(start + marker.length).split('\n')) {
    if (!line.startsWith('| ') || !line.endsWith(' |')) break;
    const parts = line.slice(2, -2).split(' | ');
    if (parts.length === 2) {
      rows.push({
        label: parts[0].replace(/\\\|/g, '|'),
        value: parts[1].replace(/\\\|/g, '|'),
      });
    }
  }
  return rows;
}

function capturePreReadabilitySpecs(
  doc: any,
  jsonLdBlocks: string[],
): { rows: SpecRow[]; description: string } {
  const rawMd = salvageSpecs(doc, jsonLdBlocks, { maxRows: MAX_PRE_SALVAGE_ROWS });
  const rows = parseDetailRowsFromMarkdown(rawMd);
  const description = [fromJsonLdDescription(jsonLdBlocks), fromDomDescription(doc)]
    .reduce((a, b) => (b.length > a.length ? b : a), '');
  return { rows, description };
}

function formatSalvagedSpecs(
  preSpecs: { rows: SpecRow[]; description: string },
  existingMarkdown: string,
): string {
  const deduped = dedupeRows(preSpecs.rows, existingMarkdown).slice(0, MAX_SALVAGED_ROWS);
  let out = rowsToMarkdown(deduped);
  if (preSpecs.description.length > MIN_SALVAGED_DESC) {
    const have = existingMarkdown.replace(/\s+/g, ' ').toLowerCase();
    const probe = preSpecs.description.slice(0, 120).toLowerCase();
    if (!have.includes(probe)) {
      out += `\n\n## Description\n\n${preSpecs.description.slice(0, MAX_SALVAGED_DESC)}\n`;
    }
  }
  return out;
}

function wrapSegmentInBody(before: string, after: string, prefix = ''): string {
  const htmlClose = after.match(/<\/html>/i);
  if (htmlClose && htmlClose.index != null) {
    return `${before}${prefix}<body>${after.slice(0, htmlClose.index)}</body>${after.slice(htmlClose.index)}`;
  }
  return `${before}${prefix}<body>${after}</body>`;
}

/**
 * linkedom's DOMParser leaves `parsed.body` empty when input omits `<body>`
 * (fragments or `<html><div>...</div></html>`). Ensure a real `<body>` exists
 * while keeping any existing `<head>` (title, JSON-LD, base) intact.
 */
function ensureBodyHtml(html: string): string {
  if (/<body[\s>]/i.test(html)) return html;
  const headClose = html.match(/<\/head>/i);
  if (headClose && headClose.index != null) {
    const splitAt = headClose.index + headClose[0].length;
    return wrapSegmentInBody(html.slice(0, splitAt), html.slice(splitAt));
  }
  const htmlOpen = html.match(/<html\b[^>]*>/i);
  if (htmlOpen && htmlOpen.index != null) {
    const start = htmlOpen.index + htmlOpen[0].length;
    return wrapSegmentInBody(html.slice(0, start), html.slice(start), '<head></head>');
  }
  return `<!DOCTYPE html><html><head></head><body>${html}</body></html>`;
}

/**
 * linkedom leaves `baseURI === null` and `documentURI === undefined` even when
 * a `<base href>` tag is inserted, breaking Readability's `_fixRelativeUris()`.
 */
function applyDocumentBaseUri(doc: any, url: string): void {
  let baseUri = url;
  const existingHref = doc.querySelector?.('base[href]')?.getAttribute?.('href');
  if (existingHref) {
    try { baseUri = new URL(existingHref, url).href; } catch { /* keep url */ }
  }
  Object.defineProperty(doc, 'baseURI', { value: baseUri, configurable: true });
  Object.defineProperty(doc, 'documentURI', { value: url, configurable: true });
}

function renderHtmlNodeWithTurndown(turndown: ReturnType<typeof createTurndownService>, htmlContent: string): string {
  // Pass turndown a NODE, not a string. Turndown's STRING path calls an internal
  // HTML parser that needs a global DOMParser/document a Worker lacks (the captured
  // "document is not defined" error). Handing it an already-parsed linkedom node
  // skips that path entirely — turndown just clones and walks the node.
  const doc: any = new (DOMParser as any)().parseFromString(
    `<!DOCTYPE html><html><body><div id="td-root">${htmlContent}</div></body></html>`,
    'text/html',
  );
  const node = doc.getElementById('td-root') || doc.body;
  return turndown.turndown(node as any);
}

export function extract(html: string, url: string): { title: string; markdown: string; wordCount: number } {
  // linkedom's DOM types don't line up with lib.dom's; treat the doc as `any`.
  const parsed: any = new (DOMParser as any)().parseFromString(ensureBodyHtml(html), 'text/html');

  // Resolve relative URLs against the source page (or its <base href>).
  applyDocumentBaseUri(parsed, url);

  // Grab JSON-LD BEFORE stripping scripts and before Readability mutates `parsed`.
  const jsonLdBlocks = readJsonLdBlocks(parsed);
  stripScriptNodes(parsed);

  // Same chat-UI cleanup as the content script (screen-reader labels;
  // role="heading" on a query bubble) before Readability runs.
  sanitizeCaptureDom(parsed);

  // Snapshot pre-Readability body HTML, title, and structured specs because
  // Readability.parse() mutates `parsed` in place and empties/gutts `parsed.body`.
  const preBodyHtml: string = parsed.body?.innerHTML || '';
  const preTitle: string = parsed.title || '';
  const preSpecs = capturePreReadabilitySpecs(parsed, jsonLdBlocks);

  const reader = new Readability(parsed, { keepClasses: true });
  const article = reader.parse();

  const htmlContent: string = article?.content || preBodyHtml;
  const rawTitle: string = article?.title || preTitle;

  const turndown = createTurndownService();
  let markdown = normalizeExtractedMarkdown(renderHtmlNodeWithTurndown(turndown, htmlContent));

  // Same coverage check as the content script. Parse the pre-Readability body
  // snapshot LAZILY inside the callback so a second DOM is built ONLY when
  // Readability actually failed coverage.
  const pageText = approxPageText(html);
  if (preBodyHtml) {
    markdown = applyCoverageFallback(
      markdown,
      pageText,
      () => renderHtmlNodeWithTurndown(turndown, preBodyHtml),
    );
  }

  // Append structured specs + seller description salvaged from the pre-Readability
  // DOM + JSON-LD blocks, deduped against whatever Readability/fallback kept.
  markdown += formatSalvagedSpecs(preSpecs, markdown);

  // Final pass, after the coverage fallback (which re-runs turndown and can
  // reintroduce a paragraph-as-heading) and every append.
  markdown = demoteRunawayHeadings(markdown);

  const title = resolveExtractedTitle(rawTitle, markdown, url);
  const wordCount = countWords(markdown);
  return { title, markdown, wordCount };
}

if (typeof self !== 'undefined') {
  self.onmessage = (e: MessageEvent<ParseReq>) => {
    const req = e.data;
    if (req?.type !== 'parse') return;
    try {
      const { title, markdown, wordCount } = extract(req.html, req.url);
      (self as any).postMessage({ id: req.id, ok: true, title, markdown, wordCount });
    } catch (err) {
      (self as any).postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}
