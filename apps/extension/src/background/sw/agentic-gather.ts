// ─────────────────────────────────────────────
// Agentic Page-Context Gather — bounded tool loop for files/links/page sections
// ─────────────────────────────────────────────

import { chatWithTools, type ToolDef } from '../llm-client';
import { gatherWebSnippets } from '../deep-researcher';
import { selectTreePaths, type RepoRef } from '../../lib/query-intent';
import { TOTAL_CTX_BUDGET, type LinkRef } from '../../lib/context-retrieval';
import { looksLikeDebugPage } from '../../lib/log-highlights';
import { isChatWebFallbackEnabled } from './media-utils';
import { fetchRepoFileBlock, fetchLinkBlock, type RepoTree } from './repo-context';

const MAX_TOOL_ROUNDS = 3;
const GATHER_TOOL_MSG_MAX_CHARS = 10_000;

export interface AgenticGatherParams {
  question: string;
  repoRef: RepoRef | null;
  tree: RepoTree | null;
  linkRefs: LinkRef[];
  signal: AbortSignal;
  pageMarkdown?: string;
  onStatus?: (s: string) => void;
}

export interface GatheredContext {
  blocks: string[];
  sources: Array<{ title: string; url: string }>;
}

interface PageHeading {
  heading: string;
  line: number;
}

interface ToolCallItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ToolCallOutcome {
  call: ToolCallItem;
  result: string;
  block: string | null;
  src: { title: string; url: string } | null;
  charCount: number;
}

interface GatherToolContext {
  question: string;
  repoRef: RepoRef | null;
  tree: RepoTree | null;
  validPaths: Set<string>;
  linkByUrl: Map<string, LinkRef>;
  pageMarkdown?: string;
  pageLines: string[];
  pageHeadings: PageHeading[];
  webAllowed: boolean;
  signal: AbortSignal;
  getUsed: () => number;
}

const READ_FILE_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read the raw contents of one repository file by its exact path.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  }
};

const READ_LINK_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: 'read_link',
    description: 'Fetch the readable content of one link found on the current page, by its exact URL.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
  }
};

const PAGE_READ_TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'read_section',
      description: 'Read a specific section of the current page by its heading text. Use the section headings from the prompt to choose which to read.',
      parameters: { type: 'object', properties: { heading: { type: 'string', description: 'The exact heading text of the section to read' } }, required: ['heading'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_page',
      description: 'Search the ENTIRE page content (not just the head shown above) for a specific string — error message, function name, file path, exception type, etc. Returns matching lines with surrounding context. Like grep for the page. Use this to find errors, tracebacks, or specific patterns anywhere in the page.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Text to search for (case-insensitive substring match)' } }, required: ['query'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_lines',
      description: 'Read a range of lines from the current page by line number. Useful for reading traceback context around a known error line.',
      parameters: { type: 'object', properties: { startLine: { type: 'number', description: 'First line number (1-indexed)' }, count: { type: 'number', description: 'Number of lines to read (max 200)' } }, required: ['startLine', 'count'] }
    }
  }
];

const SEARCH_WEB_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: 'search_web',
    description: 'Run a live web search when the page and repo cannot answer.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  }
};

function buildAgenticTools(
  hasFiles: boolean,
  hasLinks: boolean,
  hasPageMarkdown: boolean,
  webAllowed: boolean
): ToolDef[] {
  const tools: ToolDef[] = [];
  if (hasFiles) tools.push(READ_FILE_TOOL);
  if (hasLinks) tools.push(READ_LINK_TOOL);
  if (hasPageMarkdown) tools.push(...PAGE_READ_TOOLS);
  if (webAllowed) tools.push(SEARCH_WEB_TOOL);
  return tools;
}

function buildAgenticSystemPrompt(
  catalogFiles: string[],
  catalogLinks: LinkRef[],
  pageMarkdown?: string
): string {
  if (pageMarkdown && looksLikeDebugPage(pageMarkdown)) {
    return (
      `You are a smart debugger reading a CI/test/error report page. ` +
      `Your job is to find the ROOT CAUSE: what failed, why, and what was expected. ` +
      `Use search_page to find the actual error message (search "Error:", "AssertionError", ` +
      `"FAIL", "expected", "received", "×", "✗"). Then use read_section or read_lines to ` +
      `read the traceback and surrounding context. Be thorough — a good debugger looks at ` +
      `the error, the traceback, the diff, and the context before concluding.\n`
    );
  }
  return (
    `You are reading a web page to answer the user's question about it. ` +
    `Use the tools below to read the page content strategically as needed.\n` +
    (pageMarkdown
      ? `\nYou can read the page content in detail using read_section (by heading), search_page (grep), or read_lines (by line number). Start by searching for errors or reading the relevant section.\n`
      : '') +
    (catalogLinks.length
      ? `\nIf the question asks whether something is GOOD / reliable / worth it / recommended and the page itself only has specs or a listing (no verdict), do NOT stop at "the page doesn't say" — READ a linked reviews or ratings page with read_link (e.g. a "read N reviews", "arvostelua", "ratings" link) and answer from it. Follow the most relevant link before concluding you can't answer.\n`
      : '') +
    (catalogFiles.length ? `\nRepository files you may read:\n${catalogFiles.join('\n')}\n` : '') +
    (catalogLinks.length ? `\nPage links you may read:\n${catalogLinks.map(l => `${l.anchorText || l.url} — ${l.url}`).join('\n')}\n` : '')
  );
}

function indexPageHeadings(pageLines: string[]): PageHeading[] {
  const headings: PageHeading[] = [];
  const hRe = /^(#{1,4})\s+(.+)$/;
  for (let i = 0; i < pageLines.length; i++) {
    const hm = hRe.exec(pageLines[i]);
    if (!hm) continue;
    const heading = hm[2].trim();
    if (heading) headings.push({ heading, line: i + 1 });
  }
  return headings;
}

async function runReadFileTool(ctx: GatherToolContext, call: ToolCallItem): Promise<ToolCallOutcome> {
  const path = String(call.args?.path || '');
  if (!ctx.repoRef || !ctx.tree || !ctx.validPaths.has(path)) {
    return { call, result: 'path not in this repo', block: null, src: null, charCount: 0 };
  }
  const b = await fetchRepoFileBlock(ctx.repoRef, ctx.tree.branch, path);
  if (!b) return { call, result: 'file unavailable', block: null, src: null, charCount: 0 };
  if (ctx.getUsed() + b.chars > TOTAL_CTX_BUDGET) {
    return { call, result: 'context budget full', block: null, src: null, charCount: 0 };
  }
  return { call, result: `read ${path}`, block: b.block, src: null, charCount: b.chars };
}

async function runReadLinkTool(ctx: GatherToolContext, call: ToolCallItem): Promise<ToolCallOutcome> {
  const url = String(call.args?.url || '');
  const known = ctx.linkByUrl.get(url);
  if (!known) return { call, result: 'link not on the page', block: null, src: null, charCount: 0 };
  const b = await fetchLinkBlock(url, known.anchorText || url, ctx.signal);
  if (!b) return { call, result: 'unreadable', block: null, src: null, charCount: 0 };
  if (ctx.getUsed() + b.chars > TOTAL_CTX_BUDGET) {
    return { call, result: 'context budget full', block: null, src: null, charCount: 0 };
  }
  return { call, result: `read ${url}`, block: b.block, src: b.source, charCount: b.chars };
}

function runReadSectionTool(ctx: GatherToolContext, call: ToolCallItem): ToolCallOutcome {
  const heading = String(call.args?.heading || '').toLowerCase().trim();
  if (!heading) {
    const available = ctx.pageHeadings.map(h => `"${h.heading}"`).join(', ');
    return {
      call,
      result: `Heading is required.${available ? ` Available sections: ${available}` : ''}`,
      block: null, src: null, charCount: 0,
    };
  }
  const match = ctx.pageHeadings.find(h => h.heading.toLowerCase() === heading)
    || ctx.pageHeadings.find(h =>
      h.heading.toLowerCase().includes(heading) || heading.includes(h.heading.toLowerCase())
    );
  if (!match) {
    const available = ctx.pageHeadings.map(h => `"${h.heading}"`).join(', ');
    return { call, result: `Section "${heading}" not found. Available sections: ${available}`, block: null, src: null, charCount: 0 };
  }
  const startLine = match.line - 1;
  const nextIdx = ctx.pageHeadings.indexOf(match) + 1;
  const endLine = nextIdx < ctx.pageHeadings.length ? ctx.pageHeadings[nextIdx].line - 1 : ctx.pageLines.length;
  const rawSection = ctx.pageLines.slice(startLine, endLine).join('\n');
  const truncated = rawSection.length > 8000;
  const sectionText = rawSection.slice(0, 8000);
  const block = `\n\n--- SECTION: ${match.heading} ---\n${sectionText}\n--- END SECTION ---\n` +
    (truncated ? `\n(Note: this section is ${rawSection.length} chars total. Only the first 8000 are shown. Use search_page or read_lines to explore further.)\n` : '');
  const result = `read section "${match.heading}" (${sectionText.length} chars${truncated ? ` of ${rawSection.length}` : ''})`;
  return { call, result, block, src: null, charCount: sectionText.length };
}

function runSearchPageTool(ctx: GatherToolContext, call: ToolCallItem): ToolCallOutcome {
  const query = String(call.args?.query || '').toLowerCase();
  if (!query.trim()) {
    return { call, result: 'query is required', block: null, src: null, charCount: 0 };
  }
  const CONTEXT = 3;
  const matches: string[] = [];
  const seen = new Set<string>();
  let truncated = false;

  for (let i = 0; i < ctx.pageLines.length; i++) {
    if (!ctx.pageLines[i].toLowerCase().includes(query)) continue;
    const start = Math.max(0, i - CONTEXT);
    const end = Math.min(ctx.pageLines.length, i + CONTEXT + 1);
    const key = `${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (matches.length >= 10) {
      truncated = true;
      break;
    }
    matches.push([`--- line ${start + 1} ---`, ...ctx.pageLines.slice(start, end)].join('\n'));
  }
  if (matches.length === 0) return { call, result: 'no matches found', block: null, src: null, charCount: 0 };
  const body = truncated
    ? `${matches.join('\n\n')}\n\n… (more matches, refine your search)`
    : matches.join('\n\n');
  const block = `\n\n--- SEARCH: "${query}" ---\n${body}\n--- END SEARCH ---\n`;
  return { call, result: `${matches.length} match(es) for "${query}"`, block, src: null, charCount: block.length };
}

function runReadLinesTool(ctx: GatherToolContext, call: ToolCallItem): ToolCallOutcome {
  const start = Math.max(0, Math.floor((Number(call.args?.startLine) || 1) - 1));
  const count = Math.max(1, Math.min(Math.floor(Number(call.args?.count) || 50), 200));
  const end = Math.min(ctx.pageLines.length, start + count);
  if (start >= ctx.pageLines.length) {
    return { call, result: 'start line beyond page length', block: null, src: null, charCount: 0 };
  }
  const snippet = [`--- lines ${start + 1}-${end} ---`, ...ctx.pageLines.slice(start, end)];
  const block = `\n\n--- LINES ${start + 1}-${end} ---\n${snippet.join('\n')}\n--- END LINES ---\n`;
  return { call, result: `read lines ${start + 1}-${end}`, block, src: null, charCount: block.length };
}

async function runSearchWebTool(ctx: GatherToolContext, call: ToolCallItem): Promise<ToolCallOutcome> {
  const web = await gatherWebSnippets(String(call.args?.query || ctx.question), { signal: ctx.signal });
  if (!web.context) {
    return { call, result: 'no useful web results', block: null, src: null, charCount: 0 };
  }
  const block = `\n\n--- WEB RESULTS ---\n${web.context}\n--- END WEB RESULTS ---`;
  return { call, result: 'web results added', block, src: web.sources?.[0] || null, charCount: block.length };
}

function formatGatherToolContent(block: string): string {
  const trimmed = block.trim();
  if (trimmed.length <= GATHER_TOOL_MSG_MAX_CHARS) return trimmed;
  return trimmed.slice(0, GATHER_TOOL_MSG_MAX_CHARS) + '\n… (truncated for tool loop; full content saved for final answer)';
}

const unknownToolOutcome = (call: ToolCallItem): ToolCallOutcome => ({
  call, result: 'unknown tool', block: null, src: null, charCount: 0
});

type AgenticToolHandler = (ctx: GatherToolContext, call: ToolCallItem) => Promise<ToolCallOutcome> | ToolCallOutcome;

const AGENTIC_TOOL_HANDLERS = new Map<string, AgenticToolHandler>([
  ['read_file', (ctx, call) => ctx.repoRef && ctx.tree ? runReadFileTool(ctx, call) : unknownToolOutcome(call)],
  ['read_link', runReadLinkTool],
  ['read_section', (ctx, call) => ctx.pageMarkdown ? runReadSectionTool(ctx, call) : unknownToolOutcome(call)],
  ['search_page', (ctx, call) => ctx.pageMarkdown ? runSearchPageTool(ctx, call) : unknownToolOutcome(call)],
  ['read_lines', (ctx, call) => ctx.pageMarkdown ? runReadLinesTool(ctx, call) : unknownToolOutcome(call)],
  ['search_web', (ctx, call) => ctx.webAllowed ? runSearchWebTool(ctx, call) : unknownToolOutcome(call)],
]);

async function dispatchAgenticToolCall(ctx: GatherToolContext, call: ToolCallItem): Promise<ToolCallOutcome> {
  const handler = AGENTIC_TOOL_HANDLERS.get(call.name);
  if (!handler) return unknownToolOutcome(call);
  try {
    return await handler(ctx, call);
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    return { call, result: 'error fetching', block: null, src: null, charCount: 0 };
  }
}

interface GatherBudgetState {
  used: number;
  blocks: string[];
  sources: Array<{ title: string; url: string }>;
}

function shortStatus(text: string): string {
  return text.length > 60 ? text.slice(0, 60) + '…' : text;
}

function applySingleGatherOutcome(
  outcome: ToolCallOutcome,
  state: GatherBudgetState,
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
    onStatus?.('context budget full');
    messages.push({ role: 'tool', tool_call_id: call.id, content: 'context budget full' });
    return;
  }
  state.blocks.push(block);
  state.used += charCount;
  if (src) state.sources.push(src);
  onStatus?.(shortStatus(result));
  messages.push({ role: 'tool', tool_call_id: call.id, content: formatGatherToolContent(block) });
}

function applyGatherOutcomes(
  settled: ToolCallOutcome[],
  state: GatherBudgetState,
  messages: any[],
  onStatus?: (s: string) => void
): void {
  for (const outcome of settled) {
    applySingleGatherOutcome(outcome, state, messages, onStatus);
  }
}

/**
 * Bounded tool loop: the model decides which files/links/page sections to read.
 */
export async function agenticGather(params: AgenticGatherParams): Promise<GatheredContext> {
  const { question, repoRef, tree, linkRefs, signal, pageMarkdown, onStatus } = params;
  const catalogFiles = tree && repoRef ? selectTreePaths(tree.paths.filter(p => !p.endsWith('/')), question, 6_000).selected : [];
  const webAllowed = await isChatWebFallbackEnabled();
  const tools = buildAgenticTools(catalogFiles.length > 0, linkRefs.length > 0, !!pageMarkdown, webAllowed);
  if (tools.length === 0) return { blocks: [], sources: [] };

  const messages: any[] = [
    { role: 'system', content: buildAgenticSystemPrompt(catalogFiles, linkRefs.slice(0, 60), pageMarkdown) },
    { role: 'user', content: question }
  ];
  const state: GatherBudgetState = { used: 0, blocks: [], sources: [] };
  const pageLines = pageMarkdown ? pageMarkdown.split('\n') : [];
  const ctx: GatherToolContext = {
    question, repoRef, tree, signal, pageMarkdown, webAllowed,
    validPaths: new Set(catalogFiles),
    linkByUrl: new Map(linkRefs.map(l => [l.url, l])),
    pageLines,
    pageHeadings: indexPageHeadings(pageLines),
    getUsed: () => state.used,
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const resp = await chatWithTools(messages, tools, signal);
    if (resp.toolCalls.length === 0) {
      if (round === 0 && state.blocks.length === 0) throw new Error('agentic: provider made no tool calls');
      break;
    }
    messages.push(resp.assistantMessage);
    const settled = await Promise.all(resp.toolCalls.map(call => dispatchAgenticToolCall(ctx, call)));
    applyGatherOutcomes(settled, state, messages, onStatus);
    if (state.used >= TOTAL_CTX_BUDGET) break;
  }

  console.log('[CTX/agentic] gathered blocks:', state.blocks.length, 'sources:', state.sources.length);
  return { blocks: state.blocks, sources: state.sources };
}
