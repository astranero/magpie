// ─────────────────────────────────────────────
// Repository file-tree, raw file & linked-page context fetching
// ─────────────────────────────────────────────

import { scrapeUrl } from '../deep-researcher';
import { selectTreePaths, type RepoRef } from '../../lib/query-intent';
import { parseRouterSelection, selectSemantic, type RerankFn, type LinkRef, type Selection } from '../../lib/context-retrieval';
import { sendToOffscreen } from '../../lib/offscreen-client';
import { embedOpts, INTENT_LLM_TIMEOUT_MS, deadlineSignal, withTimeout } from './state';
import { pageContextCache, PAGE_CONTEXT_TTL_MS, setPageContextCache } from './page-context';

export interface RepoTree {
  paths: string[];
  branch: string;
}

export type PageCtxStrategy = 'semantic' | 'router' | 'agentic';

export type EnrichItem =
  | { kind: 'file'; path: string }
  | { kind: 'link'; url: string; title: string };

type LlmChatFn = (sys: string, hist: any[], user: string, signal?: AbortSignal) => Promise<string>;

const repoTreeCache = new Map<string, { tree: RepoTree; ts: number }>();
const REPO_TREE_TTL_MS = 10 * 60 * 1000;
const REPO_TREE_MAX_ENTRIES = 8_000; // give up on monorepos — a truncated random slice misleads
const REPO_TREE_PAGE_SIZE = 100;
const REPO_TREE_MAX_PAGES = Math.ceil(REPO_TREE_MAX_ENTRIES / REPO_TREE_PAGE_SIZE);
const REPO_FETCH_TIMEOUT_MS = 15_000;
const repoFileCache = new Map<string, { text: string; ts: number }>();
const REPO_FILE_MAX_CHARS = 14_000;
const LINKED_PAGE_BUDGET = 8_000;

function createRepoFetchDeadline(parentSignal?: AbortSignal): { signal: AbortSignal; done: () => void } {
  if (parentSignal) return deadlineSignal(parentSignal, REPO_FETCH_TIMEOUT_MS);
  return { signal: AbortSignal.timeout(REPO_FETCH_TIMEOUT_MS), done: () => {} };
}

async function fetchRepoJson(
  url: string,
  init: Omit<RequestInit, 'signal'> = {},
  parentSignal?: AbortSignal,
  requireJsonContentType = false
): Promise<any | null> {
  if (parentSignal?.aborted) {
    throw (parentSignal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  const { signal, done } = createRepoFetchDeadline(parentSignal);
  try {
    const res = await fetch(url, { ...init, signal });
    if (!res.ok) return null;
    if (requireJsonContentType && !(res.headers.get('content-type') || '').includes('json')) return null;
    return await res.json();
  } finally {
    done();
  }
}

async function fetchGitHubTree(ref: RepoRef, signal?: AbortSignal): Promise<RepoTree | null> {
  let branch = ref.branch;
  const apiBase = ref.enterpriseHost
    ? `https://${ref.enterpriseHost}/api/v3`
    : 'https://api.github.com';
  const headers = { 'Accept': 'application/vnd.github+json' };
  if (!branch) {
    const repoData = await fetchRepoJson(`${apiBase}/repos/${ref.owner}/${ref.repo}`, { headers }, signal);
    if (!repoData) return null;
    branch = repoData.default_branch as string;
  }
  const tree = await fetchRepoJson(
    `${apiBase}/repos/${ref.owner}/${ref.repo}/git/trees/${encodeURIComponent(branch!)}?recursive=1`,
    { headers },
    signal
  );
  if (!tree) return null;
  const paths = (tree.tree || []).map((t: any) => t.type === 'tree' ? `${t.path}/` : t.path).filter(Boolean);
  return { paths, branch: branch! };
}

async function resolveGitLabBranch(projectId: string, branch?: string, signal?: AbortSignal): Promise<string | null> {
  if (branch) return branch;
  const data = await fetchRepoJson(
    `https://gitlab.com/api/v4/projects/${projectId}`,
    { headers: { 'Accept': 'application/json' } },
    signal
  );
  return (data?.default_branch as string) || null;
}

async function fetchGitLabTreePage(
  projectId: string,
  branch: string,
  page: number,
  signal?: AbortSignal
): Promise<string[] | null> {
  const url =
    `https://gitlab.com/api/v4/projects/${projectId}/repository/tree` +
    `?recursive=true&per_page=${REPO_TREE_PAGE_SIZE}&page=${page}&ref=${encodeURIComponent(branch)}`;
  const items = await fetchRepoJson(url, { headers: { 'Accept': 'application/json' } }, signal);
  if (!Array.isArray(items)) return null;
  return items.map((t: any) => t.type === 'tree' ? `${t.path}/` : t.path);
}

async function fetchGitLabTree(ref: RepoRef, signal?: AbortSignal): Promise<RepoTree | null> {
  const projectId = encodeURIComponent(`${ref.owner}/${ref.repo}`);
  const branch = await resolveGitLabBranch(projectId, ref.branch, signal);
  if (!branch) return null;

  const paths: string[] = [];
  let complete = false;
  for (let page = 1; page <= REPO_TREE_MAX_PAGES + 1; page++) {
    const pagePaths = await fetchGitLabTreePage(projectId, branch, page, signal);
    if (!pagePaths) return null;
    paths.push(...pagePaths);
    if (paths.length > REPO_TREE_MAX_ENTRIES) return null;
    if (pagePaths.length < REPO_TREE_PAGE_SIZE) {
      complete = true;
      break;
    }
  }
  return complete ? { paths, branch } : null;
}

async function fetchAzureTree(ref: RepoRef, signal?: AbortSignal): Promise<RepoTree | null> {
  const data = await fetchRepoJson(
    `https://dev.azure.com/${ref.owner}/${encodeURIComponent(ref.project!)}/_apis/git/repositories/${encodeURIComponent(ref.repo)}/items?recursionLevel=Full&api-version=7.1-preview.1` +
    (ref.branch ? `&versionDescriptor.version=${encodeURIComponent(ref.branch)}&versionDescriptor.versionType=branch` : ''),
    { headers: { 'Accept': 'application/json' } },
    signal,
    true
  );
  if (!data) return null;
  const paths = (data.value || [])
    .map((t: any) => {
      const p = String(t.path || '').replace(/^\//, '');
      return p ? (t.isFolder ? `${p}/` : p) : '';
    })
    .filter(Boolean);
  return { paths, branch: ref.branch ?? '' };
}

async function resolveBitbucketBranch(ref: RepoRef, signal?: AbortSignal): Promise<string | null> {
  if (ref.branch) return ref.branch;
  const data = await fetchRepoJson(
    `https://api.bitbucket.org/2.0/repositories/${ref.owner}/${ref.repo}`,
    {},
    signal
  );
  return (data?.mainbranch?.name as string) || null;
}

async function fetchBitbucketTreePage(
  url: string,
  signal?: AbortSignal
): Promise<{ paths: string[]; next: string | null } | null> {
  const data = await fetchRepoJson(url, {}, signal);
  if (!data) return null;
  const paths = (data.values || []).map((v: any) => v.type === 'commit_directory' ? `${v.path}/` : v.path);
  return { paths, next: data.next || null };
}

async function fetchBitbucketTree(ref: RepoRef, signal?: AbortSignal): Promise<RepoTree | null> {
  const branch = await resolveBitbucketBranch(ref, signal);
  if (!branch) return null;

  const paths: string[] = [];
  let next: string | null =
    `https://api.bitbucket.org/2.0/repositories/${ref.owner}/${ref.repo}/src/${encodeURIComponent(branch)}/` +
    `?max_depth=8&pagelen=${REPO_TREE_PAGE_SIZE}&fields=values.path,values.type,next`;

  for (let page = 0; next && page < REPO_TREE_MAX_PAGES; page++) {
    const pageData = await fetchBitbucketTreePage(next, signal);
    if (!pageData) return null;
    paths.push(...pageData.paths);
    next = pageData.next;
    if (paths.length > REPO_TREE_MAX_ENTRIES) return null;
  }
  if (next !== null) return null;
  return { paths, branch };
}

const TREE_FETCHERS: Record<RepoRef['provider'], (ref: RepoRef, signal?: AbortSignal) => Promise<RepoTree | null>> = {
  github: fetchGitHubTree,
  gitlab: fetchGitLabTree,
  azure: fetchAzureTree,
  bitbucket: fetchBitbucketTree
};

export async function getRepoTree(ref: RepoRef, signal?: AbortSignal): Promise<RepoTree | null> {
  const cacheKey = `${ref.provider}:${ref.label}@${ref.branch ?? ''}`;
  const entry = repoTreeCache.get(cacheKey);
  if (entry && Date.now() - entry.ts < REPO_TREE_TTL_MS) return entry.tree;
  const tree = await TREE_FETCHERS[ref.provider](ref, signal);
  if (!tree || tree.paths.length === 0 || tree.paths.length > REPO_TREE_MAX_ENTRIES) return null;
  repoTreeCache.set(cacheKey, { tree, ts: Date.now() });
  return tree;
}

function buildRepoRawFileUrl(ref: RepoRef, branch: string, path: string): string {
  const encPath = path.split('/').map(encodeURIComponent).join('/');
  switch (ref.provider) {
    case 'github':
      return ref.enterpriseHost
        ? `https://${ref.enterpriseHost}/raw/${ref.owner}/${ref.repo}/${encodeURIComponent(branch)}/${encPath}`
        : `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${encodeURIComponent(branch)}/${encPath}`;
    case 'gitlab':
      return `https://gitlab.com/api/v4/projects/${encodeURIComponent(`${ref.owner}/${ref.repo}`)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(branch)}`;
    case 'azure':
      return `https://dev.azure.com/${ref.owner}/${encodeURIComponent(ref.project!)}/_apis/git/repositories/${encodeURIComponent(ref.repo)}/items?path=/${encPath}&api-version=7.1-preview.1` +
        (branch ? `&versionDescriptor.version=${encodeURIComponent(branch)}&versionDescriptor.versionType=branch` : '');
    case 'bitbucket':
      return `https://api.bitbucket.org/2.0/repositories/${ref.owner}/${ref.repo}/src/${encodeURIComponent(branch)}/${encPath}`;
  }
}

async function fetchRepoFileRaw(
  ref: RepoRef,
  branch: string,
  path: string,
  parentSignal?: AbortSignal
): Promise<string | null> {
  if (parentSignal?.aborted) {
    throw (parentSignal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  const url = buildRepoRawFileUrl(ref, branch, path);
  const { signal, done } = createRepoFetchDeadline(parentSignal);
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    return await res.text();
  } finally {
    done();
  }
}

export async function getPageContextStrategy(): Promise<PageCtxStrategy> {
  try {
    const s = await chrome.storage.local.get(['pageContextStrategy']);
    return s.pageContextStrategy === 'semantic' || s.pageContextStrategy === 'router' ? s.pageContextStrategy : 'agentic';
  } catch {
    return 'agentic';
  }
}

/** Offscreen cross-encoder as a plain RerankFn for the selector. */
const offscreenRerank: RerankFn = async (query, passages) => {
  try {
    const res: any = await sendToOffscreen({ action: 'OFFSCREEN_RERANK', query, passages }, undefined, embedOpts());
    return res?.ok && Array.isArray(res.scores) ? res.scores : null;
  } catch {
    return null;
  }
};

/**
 * ROUTER strategy: one small LLM call picks which files/links to open.
 */
async function selectRouter(
  question: string,
  filePaths: string[],
  links: LinkRef[],
  llmChat: LlmChatFn,
  signal: AbortSignal,
): Promise<Selection | null> {
  if (signal.aborted) throw (signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const catalogFiles = filePaths.length
    ? selectTreePaths(filePaths.filter(p => !p.endsWith('/')), question, 6_000).selected
    : [];
  const catalogLinks = links.slice(0, 60);
  if (catalogFiles.length === 0 && catalogLinks.length === 0) return { files: [], links: [] };

  const sys =
    `You choose which extra sources to open to answer a question about a web page. ` +
    `Pick ONLY what's needed — at most 3 files and 2 links, fewer is better, none if the page/your knowledge already suffices. ` +
    `Reply with ONLY a JSON object: {"files": [<exact paths>], "links": [<exact urls>], "web": <true|false>}. No prose.`;
  const user =
    `Question: ${question}\n\n` +
    (catalogFiles.length ? `Repository files:\n${catalogFiles.join('\n')}\n\n` : '') +
    (catalogLinks.length ? `Page links (title — url):\n${catalogLinks.map(l => `${l.anchorText || l.url} — ${l.url}`).join('\n')}\n` : '');
  const d = deadlineSignal(signal, INTENT_LLM_TIMEOUT_MS);
  try {
    const raw = await withTimeout(llmChat(sys, [], user, d.signal), INTENT_LLM_TIMEOUT_MS, 'router selection');
    return parseRouterSelection(raw, catalogFiles, catalogLinks);
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn('[CTX] router LLM selection failed:', e);
    return null;
  } finally {
    d.done();
  }
}

export interface SelectPageContextParams {
  strategy: PageCtxStrategy;
  question: string;
  filePaths: string[];
  links: LinkRef[];
  llmChat: LlmChatFn;
  signal: AbortSignal;
}

/** Pick the files/links to load for a page turn, per the active strategy. */
export async function selectPageContext(params: SelectPageContextParams): Promise<Selection> {
  const { strategy, question, filePaths, links, llmChat, signal } = params;
  const files = filePaths.filter(p => !p.endsWith('/'));
  if (strategy === 'router') {
    const routed = await selectRouter(question, filePaths, links, llmChat, signal);
    if (routed) return routed;
  }
  if (signal.aborted) return { files: [], links: [] };
  return selectSemantic(question, files, links, offscreenRerank);
}

/** Fetch + format one repo file for the prompt (cached, per-file capped). */
export async function fetchRepoFileBlock(
  ref: RepoRef,
  branch: string,
  path: string,
  signal?: AbortSignal
): Promise<{ block: string; chars: number } | null> {
  const cacheKey = `${ref.provider}:${ref.label}@${branch}:${path}`;
  let entry = repoFileCache.get(cacheKey);
  if (!entry || Date.now() - entry.ts > REPO_TREE_TTL_MS) {
    const text = await fetchRepoFileRaw(ref, branch, path, signal).catch((e) => {
      if (signal?.aborted) throw e;
      return null;
    });
    if (!text) return null;
    entry = { text, ts: Date.now() };
    repoFileCache.set(cacheKey, entry);
  }
  const truncated = entry.text.length > REPO_FILE_MAX_CHARS;
  const body = truncated ? entry.text.slice(0, REPO_FILE_MAX_CHARS) : entry.text;
  const ext = path.split('.').pop() || '';
  const block =
    `\n\n--- REPOSITORY FILE: ${path} (${ref.label}; fetched from the ${ref.provider} API; NOT saved) ---\n` +
    '```' + ext + '\n' + body + (truncated ? '\n… (file truncated)' : '') + '\n```\n--- END FILE ---';
  return { block, chars: body.length };
}

/** Fetch + format one followed link for the prompt (cached, budget-sliced). */
export async function fetchLinkBlock(
  url: string,
  title: string,
  signal: AbortSignal
): Promise<{ block: string; chars: number; source: { title: string; url: string } } | null> {
  if (signal.aborted) return null;
  let md: string;
  let t: string;
  const cached = pageContextCache.get(url);
  if (cached && Date.now() - cached.ts < PAGE_CONTEXT_TTL_MS) {
    md = cached.ctx.markdown;
    t = cached.ctx.title;
  } else {
    if (cached) pageContextCache.delete(url);
    const scraped = await scrapeUrl(url, signal).catch(() => null);
    if (!scraped?.markdown) return null;
    md = scraped.markdown;
    t = scraped.title || title;
    setPageContextCache(url, { ctx: { title: t, url, markdown: md }, ts: Date.now() });
  }
  const body = md.slice(0, LINKED_PAGE_BUDGET);
  const block =
    `\n\n--- LINKED PAGE (followed from the current page because it looked relevant; NOT saved) ---\n` +
    `Title: ${t}\nURL: ${url}\n\n${body}\n--- END LINKED PAGE ---\n` +
    `Attribute claims from it in plain text — you may link it inline as [${t}](${url}). No [anchor] citations.`;
  return { block, chars: body.length, source: { title: t, url } };
}
