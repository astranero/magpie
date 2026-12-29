// ─────────────────────────────────────────────
// Web-Data Agent (/data) — discover endpoints, fetch loop, analyze
// ─────────────────────────────────────────────

import { chatWithTools, type ToolDef } from '../llm-client';
import { scrapeUrl, gatherWebSnippets } from '../deep-researcher';
import { isAllowedFetchUrl, redactObservedUrl, fetchJson } from '../../lib/fetch-guard';
import { TOTAL_CTX_BUDGET } from '../../lib/context-retrieval';

const DATA_MAX_ROUNDS = 6;
const DATA_MAX_FETCHES = 30;
const DATA_PER_CALL_CHARS = 8_000;
const DATA_TOOL_MSG_MAX_CHARS = 8_000;
const DATA_HOST_MIN_GAP_MS = 400;

export interface DataGatherParams {
  question: string;
  observed: string[];
  discovered: string[];
  host: string;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
}

interface DataToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface DataToolOutcome {
  call: DataToolCall;
  result: string;
  block: string | null;
  src: { title: string; url: string } | null;
  charCount: number;
}

interface DataGatherState {
  question: string;
  observed: string[];
  discovered: string[];
  host: string;
  signal: AbortSignal;
  used: number;
  fetchCount: number;
  hostLast: Map<string, number>;
  fetchedUrls: Set<string>;
}

const DATA_AGENT_TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'list_page_api_calls',
      description: 'List candidate API endpoints for the CURRENT page: (1) the requests it actually made at runtime, and (2) api-ish URLs found in its page source. These are the site\'s real API, not guesses. Token-like values are redacted. Use them as the basis for http_get.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'http_get',
      description: 'GET a public API/JSON endpoint and return its JSON/text body. CREDENTIAL-FREE — public data only, no logins. Use it to fetch an endpoint, then paginate (next page) and fan out. Do not fetch the same URL twice.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Absolute https:// URL' } }, required: ['url'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_page',
      description: 'Fetch a full web PAGE (not an API) and read its cleaned text. Use this on a site\'s SEARCH RESULTS page — construct the search URL (host + a search path with the query + a price sort, e.g. sort=price_asc) or find it via search_web — to read the listings directly when there is no JSON API. Credential-free.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Absolute https:// URL of a page to read' } }, required: ['url'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Live web search — use to find a public API\'s docs/endpoints (e.g. Reddit .json, GitHub API) or to answer directly when no site API fits.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
    }
  }
];

function buildDataAgentPrompt(host: string): string {
  return (
    `You are a web-data agent. Gather the data that answers the user's request, then stop. Work from the user's INTENT, not from whatever tab happens to be open.\n\n` +
    `FIRST decide where the answer actually lives:\n` +
    `- The current tab is "${host || '(none)'}". Only use its endpoints (list_page_api_calls → http_get) if that site is genuinely the right source for THIS question. If the open tab is unrelated (e.g. it is Google Drive, Gmail, a docs app, or any site that does not hold the answer), IGNORE it completely — do not fetch its endpoints.\n` +
    `- For a "find / compare / cheapest / best deals / opinions on X" request, the answer lives on OTHER sites you must discover:\n` +
    `  1. Use search_web to identify the right sites for the intent — e.g. used vehicles for sale in Finland → nettimoto.com, tori.fi, nettimarkkina; product prices → the relevant shops; opinions → reddit (append /search.json?q=…).\n` +
    `  2. For each promising site, EITHER http_get its JSON search endpoint if one exists, OR fetch_page its SEARCH RESULTS url — construct it as host + a search path + the query + a sort (e.g. sort=price_asc) — and read the listings.\n` +
    `  3. Collect the actual items WITH their individual links, so the answer can list each result and link to it.\n` +
    `- Endpoints follow patterns: once you find one like \`https://site/api/search?...\`, vary its query (model, condition=used, sort=price_asc, page=2) and paginate to accumulate enough rows.\n\n` +
    `RULES:\n` +
    `- All fetches are CREDENTIAL-FREE (public data only). Budget: at most ${DATA_MAX_FETCHES} fetches. Never repeat a URL.\n` +
    `- If http_get returns HTTP 403 / a block page (common for Reddit and other sites that reject direct API calls), DO NOT retry it — that site blocks credential-free API access. Instead use fetch_page on the relevant human-readable page URL (e.g. a reddit thread or a \`site:reddit.com …\` result you found via search_web): fetch_page routes through a reader service that retrieves pages these APIs block.\n` +
    `- Try several real sources before giving up (search_web + at least two candidate sites/endpoints). NEVER claim a site "has no API" — you cannot verify that.\n` +
    `- Never invent listings, prices, or links. Only report what you actually fetched.\n` +
    `- When you have enough, stop calling tools; the final answer is written separately from the data you gathered.`
  );
}

const ALLOWED_OBSERVED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Read the MAIN-world network observer's buffer for a tab, filtered + redacted. */
export async function getObservedApiCalls(tabId: number): Promise<string[]> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => (window as any).__magpieNet || [],
    });
    const raw = (results?.[0]?.result || []) as Array<{ method: string; url: string }>;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const e of raw) {
      if (!e?.url || !isAllowedFetchUrl(e.url)) continue;
      const rawMethod = typeof e.method === 'string' ? e.method.toUpperCase() : 'GET';
      const method = ALLOWED_OBSERVED_METHODS.has(rawMethod) ? rawMethod : 'GET';
      const line = `${method} ${redactObservedUrl(e.url)}`;
      if (seen.has(line)) continue;
      seen.add(line);
      out.push(line);
      if (out.length >= 50) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Self-contained DOM scanner injected into the tab via chrome.scripting.executeScript.
 * Must NOT reference outer module scope because Chrome serializes the function body.
 */
function collectEndpointsInPage(): { host: string; url: string; candidates: string[] } {
  const found = new Set<string>();
  const push = (u: string) => {
    try {
      const a = new URL(u, location.href).href;
      if (/^https?:/.test(a)) found.add(a);
    } catch { /* ignore invalid URL */ }
  };
  const html = document.documentElement.outerHTML;
  const apiish = '(?:/api/|/rest/|/graphql|/gql|/v\\d+/|/ajax/|\\.json)';
  const patterns: Array<[RegExp, number]> = [
    [new RegExp('["\'`](/[^"\'`\\s]*?' + apiish + '[^"\'`\\s]*)["\'`]', 'gi'), 1],
    [new RegExp('https?://[^"\'`\\s)]+' + apiish + '[^"\'`\\s)]*', 'gi'), 0],
  ];
  for (const [re, group] of patterns) {
    let m: RegExpExecArray | null;
    for (let n = 0; (m = re.exec(html)) !== null && n < 300; n++) push(m[group]);
  }
  const apiTest = new RegExp(apiish, 'i');
  document.querySelectorAll('link[href],script[src],a[href]').forEach(el => {
    const h = el.getAttribute('href') ?? el.getAttribute('src') ?? '';
    if (apiTest.test(h)) push(h);
  });
  return { host: location.host, url: location.href, candidates: Array.from(found).slice(0, 60) };
}

/**
 * Discover candidate API endpoints from the page SOURCE at call time.
 */
export async function discoverPageEndpoints(tabId: number): Promise<{ host: string; url: string; candidates: string[] }> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectEndpointsInPage,
    });
    const r = (results?.[0]?.result || { host: '', url: '', candidates: [] }) as { host: string; url: string; candidates: string[] };
    const candidates = (r.candidates || []).filter(isAllowedFetchUrl).map(redactObservedUrl).slice(0, 40);
    return { host: r.host || '', url: r.url || '', candidates };
  } catch {
    return { host: '', url: '', candidates: [] };
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function throttleHost(hostLast: Map<string, number>, url: string, signal?: AbortSignal): Promise<string> {
  let host = '';
  try { host = new URL(url).host; } catch { /* ignore */ }
  const now = Date.now();
  const prev = hostLast.get(host);
  const nextAt = prev === undefined ? now : Math.max(now, prev + DATA_HOST_MIN_GAP_MS);
  hostLast.set(host, nextAt);
  const wait = nextAt - now;
  if (wait > 0) await sleep(wait, signal);
  return host;
}

function checkFetchEligibility(url: string, state: DataGatherState): string | null {
  if (state.fetchCount >= DATA_MAX_FETCHES) return 'fetch budget exhausted';
  if (state.fetchedUrls.has(url)) return 'already fetched that URL';
  if (!isAllowedFetchUrl(url)) return 'URL blocked by policy (https, or http to loopback only; no assets/trackers)';
  return null;
}

function reserveFetchSlot(url: string, state: DataGatherState): string | null {
  const rejection = checkFetchEligibility(url, state);
  if (rejection) return rejection;
  state.fetchCount++;
  state.fetchedUrls.add(url);
  return null;
}

function runListPageApiCalls(state: DataGatherState, call: DataToolCall): DataToolOutcome {
  const parts: string[] = [];
  if (state.observed.length) parts.push(`OBSERVED (requests the page made at runtime):\n${state.observed.join('\n')}`);
  if (state.discovered.length) parts.push(`FROM PAGE SOURCE (api-ish URLs found in the page):\n${state.discovered.join('\n')}`);
  if (!parts.length) {
    return {
      call,
      result: 'no endpoints observed or found in the page source — try a same-origin /api/ guess or search_web',
      block: null, src: null, charCount: 0
    };
  }
  const block = `\n\n--- CANDIDATE API ENDPOINTS (${state.host}) ---\n${parts.join('\n\n')}\n--- END ---\n`;
  return {
    call,
    result: `${state.observed.length} observed + ${state.discovered.length} from source`,
    block, src: null, charCount: block.length
  };
}

async function runHttpGetTool(state: DataGatherState, call: DataToolCall): Promise<DataToolOutcome> {
  const url = String(call.args?.url || '').trim();
  const rejection = reserveFetchSlot(url, state);
  if (rejection) return { call, result: rejection, block: null, src: null, charCount: 0 };

  const targetHost = await throttleHost(state.hostLast, url, state.signal);
  throwIfAborted(state.signal);

  const r = await fetchJson(url, { signal: state.signal, maxChars: DATA_PER_CALL_CHARS });
  throwIfAborted(state.signal);
  if (!r.ok && (r.status === 403 || r.status === 429)) {
    return {
      call,
      result: `blocked (HTTP ${r.status}) — ${targetHost} rejects direct API calls; use fetch_page on the page URL instead`,
      block: null, src: null, charCount: 0
    };
  }
  const body = r.json !== undefined ? JSON.stringify(r.json).slice(0, DATA_PER_CALL_CHARS) : (r.text || '');
  if (!r.ok || !body) {
    return { call, result: `fetch failed: HTTP ${r.status}${r.error ? ' — ' + r.error : ''}`, block: null, src: null, charCount: 0 };
  }
  const block = `\n\n--- GET ${url} (HTTP ${r.status}) ---\n${body}\n--- END ---\n`;
  return { call, result: `fetched ${url} (${r.status})`, block, src: { title: url, url }, charCount: block.length };
}

async function runFetchPageTool(state: DataGatherState, call: DataToolCall): Promise<DataToolOutcome> {
  const url = String(call.args?.url || '').trim();
  const rejection = reserveFetchSlot(url, state);
  if (rejection) return { call, result: rejection, block: null, src: null, charCount: 0 };

  await throttleHost(state.hostLast, url, state.signal);
  throwIfAborted(state.signal);

  const page = await scrapeUrl(url, state.signal).catch((e) => {
    if (state.signal.aborted) throw e;
    return null;
  });
  throwIfAborted(state.signal);
  const md = (page?.markdown || '').slice(0, DATA_PER_CALL_CHARS * 2);
  if (!md) return { call, result: 'page unreadable or empty', block: null, src: null, charCount: 0 };

  const block = `\n\n--- PAGE ${url} ---\n${md}\n--- END ---\n`;
  return { call, result: `read page ${url}`, block, src: { title: page?.title || url, url }, charCount: block.length };
}

async function runDataSearchWebTool(state: DataGatherState, call: DataToolCall): Promise<DataToolOutcome> {
  const web = await gatherWebSnippets(String(call.args?.query || state.question), { signal: state.signal });
  throwIfAborted(state.signal);
  if (!web.context) {
    return { call, result: 'no useful web results', block: null, src: null, charCount: 0 };
  }
  const block = `\n\n--- WEB RESULTS ---\n${web.context}\n--- END WEB RESULTS ---`;
  return { call, result: 'web results added', block, src: web.sources?.[0] || null, charCount: block.length };
}

function formatDataToolContent(block: string): string {
  const trimmed = block.trim();
  if (trimmed.length <= DATA_TOOL_MSG_MAX_CHARS) return trimmed;
  return trimmed.slice(0, DATA_TOOL_MSG_MAX_CHARS) + '\n… (truncated for tool loop; full content saved for final answer)';
}

async function dispatchDataToolCall(state: DataGatherState, call: DataToolCall): Promise<DataToolOutcome> {
  try {
    if (call.name === 'list_page_api_calls') return runListPageApiCalls(state, call);
    if (call.name === 'http_get') return await runHttpGetTool(state, call);
    if (call.name === 'fetch_page') return await runFetchPageTool(state, call);
    if (call.name === 'search_web') return await runDataSearchWebTool(state, call);
    return { call, result: 'unknown tool', block: null, src: null, charCount: 0 };
  } catch (e) {
    if (state.signal.aborted) throw e;
    return { call, result: 'error fetching', block: null, src: null, charCount: 0 };
  }
}

function shortStatus(text: string): string {
  return text.length > 60 ? text.slice(0, 60) + '…' : text;
}

function applySingleDataOutcome(
  outcome: DataToolOutcome,
  state: DataGatherState,
  blocks: string[],
  sources: Array<{ title: string; url: string }>,
  messages: any[],
  onStatus?: (s: string) => void
): void {
  const { call, result, block, src, charCount } = outcome;
  if (!block) {
    onStatus?.(shortStatus(result));
    messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    return;
  }
  if (state.used + charCount > TOTAL_CTX_BUDGET) {
    onStatus?.('skipped: context budget full');
    messages.push({ role: 'tool', tool_call_id: call.id, content: 'skipped: context budget full' });
    return;
  }
  blocks.push(block);
  state.used += charCount;
  if (src) sources.push(src);
  onStatus?.(shortStatus(result));
  messages.push({ role: 'tool', tool_call_id: call.id, content: formatDataToolContent(block) });
}

function applyDataToolOutcomes(
  settled: DataToolOutcome[],
  state: DataGatherState,
  blocks: string[],
  sources: Array<{ title: string; url: string }>,
  messages: any[],
  onStatus?: (s: string) => void
): void {
  for (const outcome of settled) {
    applySingleDataOutcome(outcome, state, blocks, sources, messages, onStatus);
  }
}

/**
 * The web-data agent loop: paginates + fans out over public endpoints and web pages.
 */
export async function agenticDataGather(
  params: DataGatherParams
): Promise<{ blocks: string[]; sources: Array<{ title: string; url: string }> }> {
  const { question, observed, discovered, host, signal, onStatus } = params;
  const messages: any[] = [
    { role: 'system', content: buildDataAgentPrompt(host) },
    { role: 'user', content: question }
  ];
  const blocks: string[] = [];
  const sources: Array<{ title: string; url: string }> = [];
  const state: DataGatherState = {
    question, observed, discovered, host, signal,
    used: 0, fetchCount: 0, hostLast: new Map(), fetchedUrls: new Set(),
  };

  for (let round = 0; round < DATA_MAX_ROUNDS; round++) {
    const resp = await chatWithTools(messages, DATA_AGENT_TOOLS, signal);
    if (resp.toolCalls.length === 0) break;
    messages.push(resp.assistantMessage);

    const settled = await Promise.all(resp.toolCalls.map(call => dispatchDataToolCall(state, call)));
    throwIfAborted(signal);
    applyDataToolOutcomes(settled, state, blocks, sources, messages, onStatus);
    if (state.used >= TOTAL_CTX_BUDGET || state.fetchCount >= DATA_MAX_FETCHES) break;
  }

  throwIfAborted(signal);
  console.log('[DATA] gathered blocks:', blocks.length, 'fetches:', state.fetchCount);
  return { blocks, sources };
}
