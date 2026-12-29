// ─────────────────────────────────────────────
// Azure DevOps & CI Raw-Log Extraction Helpers
// ─────────────────────────────────────────────
// Pulls complete plain-text logs from CI/build-log viewers (sidestepping DOM
// virtualization) and traverses Azure DevOps Timeline APIs for failing steps.

/** Hard ceiling on how many failed-step logs we fetch in one traversal. */
const MAX_FAILED_STEP_LOGS = 40;
/** Shared character budget across all failed-step logs in a build. */
const MAX_TOTAL_FAILED_LOG_CHARS = 150_000;
const MIN_CHARS_PER_STEP_LOG = 4_000;
/** How many recent failed runs to traverse into on the pipeline history page. */
const MAX_FAILED_RUNS = 3;

export function resolveAbsUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  try { return new URL(u, document.baseURI).href; } catch { return null; }
}

function resolveHttpRawLogHref(href: string | null | undefined): string | null {
  const trimmed = (href || '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  try {
    const parsed = new URL(trimmed, document.baseURI);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Best-effort absolute URL for a "raw log" endpoint on CI/build-log viewer
 * pages (Azure DevOps, GitHub Actions, GitLab, Jenkins, ...).
 */
export function findRawLogUrl(): string | null {
  const adoLinks = document.querySelectorAll<HTMLAnchorElement>(
    'a#__bolt-download, a[aria-label="View raw log" i], a[href*="/_apis/build/builds/"][href*="/logs/"]'
  );
  for (const link of adoLinks) {
    const resolved = resolveHttpRawLogHref(link.getAttribute('href'));
    if (resolved) return resolved;
  }

  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (!/^(view raw log|raw log|complete raw|view as plain text|download( full)? log)$/i.test((link.textContent || '').trim())) {
      continue;
    }
    const resolved = resolveHttpRawLogHref(link.getAttribute('href'));
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Truncate long text keeping BOTH ends, not just the head, so CI failures
 * near the end of a build log are preserved.
 */
export function truncateKeepingTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.25);
  const tailChars = maxChars - headChars;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headChars)}\n\n… [${omitted.toLocaleString()} characters omitted] …\n\n${text.slice(-tailChars)}`;
}

function findAdoBaseAndParam(
  pathTest: RegExp,
  stripPattern: RegExp,
  paramName: string
): { base: string; paramValue: string } | null {
  if (!pathTest.test(location.pathname)) return null;
  const paramValue = new URLSearchParams(location.search).get(paramName);
  if (!paramValue) return null;
  const base = location.origin + location.pathname.replace(stripPattern, '');
  return { base, paramValue };
}

function findAdoBuildApiBase(): { apiBase: string; buildId: string } | null {
  const match = findAdoBaseAndParam(/\/_build(\/.*)?$/i, /\/_build(\/.*)?$/i, 'buildId');
  if (!match) return null;
  return {
    apiBase: `${match.base}/_apis/build/builds/${encodeURIComponent(match.paramValue)}`,
    buildId: match.paramValue,
  };
}

function findAdoPipelineApiBase(): { apiBase: string; definitionId: string } | null {
  const match = findAdoBaseAndParam(/\/_build(\/.*)?$/i, /\/_build.*/i, 'definitionId');
  if (!match) return null;
  return { apiBase: `${match.base}/_apis/build`, definitionId: match.paramValue };
}

async function tryFetchJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (res.ok) return await res.json();
  } catch { /* ignore — caller falls back */ }
  return null;
}

async function fetchAdoStepLog(apiBase: string, record: any, perStepBudget: number): Promise<string> {
  const res = await fetch(`${apiBase}/logs/${record.log.id}`, { credentials: 'include' });
  if (!res.ok) throw new Error(`log ${record.log.id}: HTTP ${res.status}`);
  const text = await res.text();
  const name = record.name || record.task?.name || `Step ${record.log.id}`;
  return `## Failed step: ${name}\n\n${truncateKeepingTail(text, perStepBudget)}`;
}

async function fetchAdoFailedStepLogs(apiBase: string): Promise<string> {
  const timeline = await tryFetchJson(`${apiBase}/timeline?api-version=6.0`)
    ?? await tryFetchJson(`${apiBase}/timeline`);
  const records: any[] = Array.isArray(timeline?.records) ? timeline.records : [];
  const failed = records
    .filter(r => r?.result === 'failed' && r?.log?.id != null)
    .slice(0, MAX_FAILED_STEP_LOGS);
  if (!failed.length) return '';

  const perStepBudget = Math.max(
    MIN_CHARS_PER_STEP_LOG,
    Math.floor(MAX_TOTAL_FAILED_LOG_CHARS / failed.length)
  );
  const results = await Promise.allSettled(
    failed.map(r => fetchAdoStepLog(apiBase, r, perStepBudget))
  );

  return results
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
    .map(r => r.value)
    .join('\n\n---\n\n');
}

async function fetchAdoRecentFailedRunsLogs(apiBase: string, definitionId: string): Promise<string> {
  const query = `definitionId=${encodeURIComponent(definitionId)}&statusFilter=completed&resultFilter=failed&$top=${MAX_FAILED_RUNS}`;
  const list = await tryFetchJson(`${apiBase}/builds?${query}&api-version=6.0`)
    ?? await tryFetchJson(`${apiBase}/builds?${query}`);
  const runs: any[] = Array.isArray(list?.value) ? list.value : [];
  if (!runs.length) return '';

  const results = await Promise.allSettled(
    runs.map(async (run) => {
      const failedLogs = await fetchAdoFailedStepLogs(`${apiBase}/builds/${run.id}`);
      if (!failedLogs) return '';
      const label = run.buildNumber || `Run ${run.id}`;
      return `# Run ${label} (failed)\n\n${failedLogs}`;
    })
  );

  return results
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled' && !!r.value)
    .map(r => r.value)
    .join('\n\n===\n\n');
}

/**
 * Attempt Azure DevOps build or pipeline-runs failed-step log traversal.
 * Returns formatted markdown + wordCount, or null to fall through.
 */
export async function tryScrapeAdoBuildLogs(
  title: string
): Promise<{ markdown: string; wordCount: number } | null> {
  const adoBuild = findAdoBuildApiBase();
  if (adoBuild) {
    try {
      const failedLogs = await fetchAdoFailedStepLogs(adoBuild.apiBase);
      if (failedLogs) {
        const markdown = `# ${title}\n\n${failedLogs}`;
        return { markdown, wordCount: markdown.split(/\s+/).filter(w => w.length > 0).length };
      }
    } catch { /* fall through */ }
    return null;
  }

  const adoPipeline = findAdoPipelineApiBase();
  if (!adoPipeline) return null;
  try {
    const failedRunsLogs = await fetchAdoRecentFailedRunsLogs(adoPipeline.apiBase, adoPipeline.definitionId);
    if (failedRunsLogs) {
      const markdown = `# ${title}\n\n${failedRunsLogs}`;
      return { markdown, wordCount: markdown.split(/\s+/).filter(w => w.length > 0).length };
    }
  } catch { /* fall through */ }
  return null;
}

const CI_LOG_DOM_SELECTOR = [
  'a#__bolt-download',
  'a[aria-label="View raw log" i]',
  'a[href*="/_apis/build/builds/"][href*="/logs/"]',
  '.bolt-log-viewer',
  'pre.console-output',
  '.js-build-trace',
  '[data-testid="job-log"]',
  '.job-log-viewer',
].join(', ');

const CI_LOG_PATH_PATTERNS = [
  /\/actions\/runs\/\d+\/job\/\d+/i,
  /\/-\/jobs\/\d+/i,
  /\/job\/[^/]+\/\d+\/console/i,
  /\.log$/i,
];

const RAW_LOG_LINK_TEXT_RE = /^(view raw log|raw log|complete raw|download( full)? log)$/i;

function isPlainTextContentType(contentType: string | null | undefined): boolean {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  return ct === 'text/plain' || ct === 'text/x-log' || ct === 'text/log';
}

function hasCiLogViewerMarkers(): boolean {
  if (document.querySelector(CI_LOG_DOM_SELECTOR)) return true;
  const pathname = location.pathname || '';
  if (CI_LOG_PATH_PATTERNS.some(re => re.test(pathname))) return true;
  return Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .some(a => RAW_LOG_LINK_TEXT_RE.test((a.textContent || '').trim()));
}

function measurePreTextStats(): { textLength: number; lineCount: number } {
  const pres = Array.from(document.querySelectorAll('pre'));
  let textLength = 0;
  let lineCount = 0;
  for (const pre of pres) {
    if (pre.parentElement?.closest('pre')) continue;
    const text = (pre.textContent || '').trim();
    if (!text) continue;
    textLength += text.length;
    lineCount += text.split('\n').length;
  }
  return { textLength, lineCount };
}

export function isLogLikePage(totalText: string): boolean {
  if (isPlainTextContentType(document.contentType)) return true;
  if (hasCiLogViewerMarkers()) return true;

  const trimmedLen = totalText.trim().length;
  if (trimmedLen === 0) return false;

  const { textLength, lineCount } = measurePreTextStats();
  if (textLength === 0) return false;
  const preRatio = textLength / trimmedLen;
  return preRatio > 0.6 && (textLength >= 1000 || lineCount >= 20);
}

async function tryFetchRawLogText(totalText: string): Promise<string | null> {
  const rawLogUrl = findRawLogUrl();
  if (!rawLogUrl) return null;
  try {
    const res = await fetch(rawLogUrl, { credentials: 'include' });
    if (!res.ok) return null;
    if (!isPlainTextContentType(res.headers?.get?.('content-type'))) return null;
    const rawText = await res.text();
    if (rawText.trim().length >= totalText.trim().length * 0.5) {
      return rawText;
    }
  } catch { /* fall through to innerText */ }
  return null;
}

/**
 * Fast-path extraction for high-monospace / CI log pages.
 * Prefers the raw-log endpoint when available, otherwise falls back to innerText.
 */
export async function tryScrapeLogPage(): Promise<{ markdown: string; wordCount: number } | null> {
  const totalText = document.body?.innerText ?? document.body?.textContent ?? '';
  if (!isLogLikePage(totalText)) return null;

  const rawText = await tryFetchRawLogText(totalText);
  const source = rawText ?? totalText;
  if (!source.trim()) return null;
  const wordCount = source.split(/\s+/).filter(w => w.length > 0).length;
  return { markdown: truncateKeepingTail(source, 100000), wordCount };
}
