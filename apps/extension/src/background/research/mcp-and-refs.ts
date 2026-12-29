import { sendToOffscreen } from '../../lib/offscreen-client';
import { getPage, savePage } from '../../lib/research-store';
import { checkContentQuality } from '../../lib/quality-gate';
import { partitionRefs, type HarvestedRef } from '../../lib/reference-harvest';
import { getMcpServers, McpConnection, isSearchLikeTool, argsForQuery } from '../../lib/mcp-client';
import { runSlidingWindow } from '../../lib/research-perf';
import { fetchArxivFullText } from './academic-api';
import { indexResearchDoc } from './indexing';
import { getOffscreenHeap, throwIfAborted, yieldToEventLoop } from './runtime-state';
import { extractArxivId, sourceTier } from './sources';
import { scrapeUrl } from './web-gathering';
import type { AgentLabel, AgentOutcome, SourceRecord } from './types';

let mcpUrlSeq = 0;

/**
 * Build a distinct per-tool / per-run URL under the MCP server's host so
 * saveDocument (exact URL dedup) and dedupeSourceRecords (canonicalSourceKey
 * on pathname) do not collapse separate tools or subsequent research runs.
 */
export function buildMcpResultUrl(serverUrl: string, toolName: string, topic: string): string {
  const safeTool = encodeURIComponent(toolName || 'tool');
  const topicSlug = encodeURIComponent((topic || 'query').trim().slice(0, 40) || 'query');
  const unique = `${Date.now().toString(36)}-${(++mcpUrlSeq).toString(36)}`;
  const pathSuffix = `/tool/${safeTool}/${topicSlug}-${unique}`;
  try {
    const parsed = new URL(serverUrl);
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') + pathSuffix;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return `${serverUrl.replace(/\/+$/, '')}${pathSuffix}`;
  }
}

async function runSingleMcpTool(opts: {
  conn: McpConnection;
  server: { name: string; url: string };
  tool: any;
  topic: string;
  projectId: string;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
}): Promise<{ docId: string; source: SourceRecord } | null> {
  const { conn, server, tool, topic, projectId, onProgress, signal } = opts;
  if (signal?.aborted) throwIfAborted(signal);
  const args = argsForQuery(tool, topic);
  if (!args) {
    onProgress(`[MCP] ${server.name}/${tool.name}: no fillable query param — skipping`);
    return null;
  }
  onProgress(`[MCP] ${server.name}: calling ${tool.name}…`);
  try {
    const text = await conn.callTool(tool.name, args);
    if (signal?.aborted) throwIfAborted(signal);
    const gate = checkContentQuality(text, `${server.name}/${tool.name}`);
    if (!gate.pass) {
      onProgress(`[MCP] ${server.name}/${tool.name}: result rejected (${gate.reason})`);
      return null;
    }
    const title = `MCP: ${server.name} — ${tool.name} ("${topic.slice(0, 60)}")`;
    const mcpUrl = buildMcpResultUrl(server.url, tool.name, topic);
    const mcpDocId = await indexResearchDoc(projectId, title, mcpUrl, text, 'MCP');
    onProgress(`[MCP] ✓ ${server.name}/${tool.name} returned usable content`);
    return {
      docId: mcpDocId,
      source: { url: mcpUrl, title, label: 'MCP', docId: mcpDocId, tier: 'standard' },
    };
  } catch (e: any) {
    if (signal?.aborted) throwIfAborted(signal);
    if (e?.name === 'AbortError') throw e;
    onProgress(`[MCP] ✗ ${server.name}/${tool.name}: ${e?.message ?? e}`);
    return null;
  }
}

async function queryMcpServer(
  server: any,
  projectId: string,
  topic: string,
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<{ sources: SourceRecord[]; docIds: string[] }> {
  if (signal?.aborted) throwIfAborted(signal);
  const sources: SourceRecord[] = [];
  const docIds: string[] = [];
  try {
    const conn = new McpConnection(server);
    const tools = (await conn.listTools()).filter(isSearchLikeTool).slice(0, 2);
    if (signal?.aborted) throwIfAborted(signal);
    if (tools.length === 0) {
      onProgress(`[MCP] ${server.name}: no search-like tools — skipping`);
      return { sources, docIds };
    }
    for (const tool of tools) {
      if (signal?.aborted) throwIfAborted(signal);
      const hit = await runSingleMcpTool({ conn, server, tool, topic, projectId, onProgress, signal });
      if (hit) {
        docIds.push(hit.docId);
        sources.push(hit.source);
      }
    }
  } catch (e: any) {
    if (signal?.aborted) throwIfAborted(signal);
    if (e?.name === 'AbortError') throw e;
    onProgress(`[MCP] ${server.name} unreachable (${e?.message ?? e}) — continuing`);
  }
  return { sources, docIds };
}

/** MCP agent: query enabled user-registered MCP servers' search-like tools. */
export async function runMcpAgent(
  projectId: string,
  topic: string,
  onProgress: (s: string) => void,
  signal?: AbortSignal
): Promise<AgentOutcome> {
  const sources: SourceRecord[] = [];
  const docIds: string[] = [];
  const servers = (await getMcpServers()).filter(s => s.enabled);
  if (servers.length === 0) return { label: 'MCP', sources, docIds };

  for (const server of servers) {
    if (signal?.aborted) throwIfAborted(signal);
    const res = await queryMcpServer(server, projectId, topic, onProgress, signal);
    sources.push(...res.sources);
    docIds.push(...res.docIds);
  }
  return { label: 'MCP', sources, docIds };
}

/** Score web-reference anchor text against the topic with the offscreen reranker. */
async function scoreWebRefs(topic: string, refs: HarvestedRef[]): Promise<HarvestedRef[]> {
  if (refs.length === 0) return [];
  try {
    const res: any = await sendToOffscreen({
      action: 'OFFSCREEN_RERANK',
      query: topic,
      passages: refs.map(r => r.anchorText || r.url),
    });
    if (res?.ok && Array.isArray(res.scores)) {
      return refs.filter((_, i) => (res.scores[i] ?? -99) > -4);
    }
  } catch { /* reranker unavailable — fall through */ }
  return refs;
}

interface RefFetchResult {
  docId?: string;
  source?: SourceRecord;
  ref: HarvestedRef;
  ok: boolean;
}

async function ingestArxivReference(
  arxivId: string,
  ref: HarvestedRef,
  projectId: string,
  signal?: AbortSignal
): Promise<RefFetchResult | null> {
  const url = `https://arxiv.org/abs/${arxivId}`;
  const existingCache = await getPage(url).catch(() => null);
  const fullText = await fetchArxivFullText(arxivId, signal);
  if (!fullText) return null;

  const title = existingCache?.title || `arXiv:${arxivId}`;
  if (!existingCache) {
    await savePage({ url, title, markdown: fullText, label: 'ACADEMIC' }).catch(() => {});
  }
  const refDocId = await indexResearchDoc(projectId, title, url, fullText, 'ACADEMIC');
  return {
    docId: refDocId,
    source: { url, title, label: 'ACADEMIC', docId: refDocId, tier: 'high' },
    ref,
    ok: true,
  };
}

async function ingestWebReference(
  ref: HarvestedRef,
  outcomeLabel: AgentLabel,
  projectId: string,
  signal?: AbortSignal
): Promise<RefFetchResult> {
  const cached = await getPage(ref.url).catch(() => null);
  const scraped = cached
    ? { title: cached.title, markdown: cached.markdown }
    : await scrapeUrl(ref.url, signal);
  if (!scraped?.markdown) return { ref, ok: false };

  const title = scraped.title || ref.url;
  if (!cached) {
    await savePage({ url: ref.url, title, markdown: scraped.markdown, label: outcomeLabel }).catch(() => {});
  }
  const refDocId = await indexResearchDoc(projectId, title, ref.url, scraped.markdown, outcomeLabel);
  return {
    docId: refDocId,
    source: { url: ref.url, title, label: outcomeLabel, docId: refDocId, tier: sourceTier(ref.url) },
    ref,
    ok: true,
  };
}

async function processSingleReference(
  ref: HarvestedRef,
  ctx: {
    projectId: string;
    outcomeLabel: AgentLabel;
    signal?: AbortSignal;
    results: RefFetchResult[];
    state: { heapTripped: boolean };
  }
): Promise<void> {
  if (ctx.signal?.aborted) throwIfAborted(ctx.signal);
  if (ctx.state.heapTripped) return;
  try {
    const arxivId = extractArxivId(ref.url);
    const arxivRes = arxivId ? await ingestArxivReference(arxivId, ref, ctx.projectId, ctx.signal) : null;
    const outcome = arxivRes ?? await ingestWebReference(ref, ctx.outcomeLabel, ctx.projectId, ctx.signal);
    ctx.results.push(outcome);
    if (outcome.ok) {
      const heapMB = await getOffscreenHeap();
      if (heapMB !== undefined && heapMB >= 2100) ctx.state.heapTripped = true;
      await yieldToEventLoop();
    }
  } catch (err: any) {
    if (ctx.signal?.aborted || err?.name === 'AbortError') throw err;
    ctx.results.push({ ref, ok: false });
  }
}

export interface FollowReferencesOptions {
  projectId: string;
  topic: string;
  refs: HarvestedRef[];
  budget: number;
  onProgress: (s: string) => void;
  signal?: AbortSignal;
  academicOnly?: boolean;
}

/** Follow harvested references with bounded concurrency, cache reuse, and heap guard. */
export async function followReferences(opts: FollowReferencesOptions): Promise<AgentOutcome> {
  const sources: SourceRecord[] = [];
  const docIds: string[] = [];
  const outcomeLabel: AgentLabel = opts.academicOnly ? 'ACADEMIC' : 'WEB';
  const { citations, web } = partitionRefs(opts.refs);
  const scoredWeb = opts.academicOnly ? [] : await scoreWebRefs(opts.topic, web);
  const chosen = [...citations, ...scoredWeb].slice(0, opts.budget);
  if (chosen.length === 0) return { label: outcomeLabel, sources, docIds };

  opts.onProgress(`[REFS] Following ${chosen.length} reference(s) from sources (${citations.length} arXiv/DOI, ${scoredWeb.length} web)`);

  const results: RefFetchResult[] = [];
  const state = { heapTripped: false };
  await runSlidingWindow(
    chosen,
    4,
    ref => processSingleReference(ref, {
      projectId: opts.projectId,
      outcomeLabel,
      signal: opts.signal,
      results,
      state,
    }),
    { signal: opts.signal, shouldStop: () => state.heapTripped }
  );
  if (opts.signal?.aborted) throwIfAborted(opts.signal);

  for (const r of results) {
    if (r.ok && r.docId) {
      docIds.push(r.docId);
      if (r.source) sources.push(r.source);
      opts.onProgress(`[REFS] ✓ ${r.ref.url}`);
    } else {
      opts.onProgress(`[REFS] ✗ ${r.ref.url}`);
    }
  }
  return { label: outcomeLabel, sources, docIds };
}
