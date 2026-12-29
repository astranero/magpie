// ─────────────────────────────────────────────
// Ephemeral Page Content Formatting & Selective Enrichment
// ─────────────────────────────────────────────

import { chatWithCustom } from '../llm-client';
import { gatherWebSnippets, isJunkUrl } from '../deep-researcher';
import {
  parseRepoUrl, selectTreePaths, formatTreeBlock,
  isStructureQuestion, isImplementationQuestion, findRepoUrlInText,
  isPageMetaQuestion, questionKeywords, type RepoRef
} from '../../lib/query-intent';
import { harvestReferences } from '../../lib/reference-harvest';
import { fetchWithinBudget, type LinkRef, type Selection } from '../../lib/context-retrieval';
import { looksLikeBuildLog, looksLikeDebugPage, extractLogHighlights } from '../../lib/log-highlights';
import { wrapUntrustedContent } from '../../lib/prompt-guard';
import type { PageContext } from './page-context';
import {
  getRepoTree, getPageContextStrategy, selectPageContext,
  fetchRepoFileBlock, fetchLinkBlock,
  type RepoTree, type EnrichItem
} from './repo-context';
import { agenticGather, type GatheredContext } from './agentic-gather';

function formatPageHeadAndIndex(md: string): string {
  const MAX_HEAD = 4000;
  if (md.length <= MAX_HEAD) return md;

  const headingRe = /^(#{1,4})\s+(.+)$/gm;
  const headings: string[] = [];
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRe.exec(md)) !== null) {
    headings.push(hMatch[2].trim());
  }
  const head = md.slice(0, MAX_HEAD);
  if (headings.length <= 2) return head;

  const list = headings.slice(0, 30).map(h => `"${h}"`).join(', ') + (headings.length > 30 ? '…' : '');
  return (
    head +
    `\n\nThe page has ${headings.length} sections total. The first few are shown above. ` +
    `If you need to read a specific section, the user can ask or you can call read_section during enrichment.\n` +
    `All section headings: ${list}`
  );
}

function buildPageBaseBlock(pageContext: PageContext): string {
  const pageBlock = wrapUntrustedContent('CURRENT_PAGE', formatPageHeadAndIndex(pageContext.markdown));
  const guidance = looksLikeDebugPage(pageContext.markdown)
    ? `You are a smart debugger. Analyze the page content above to find the ROOT CAUSE. ` +
      `Start by looking at any error message, traceback, or diff shown above. ` +
      `If the head doesn't contain the error, the enrichment phase will read the deeper sections. ` +
      `Be thorough: name the exact error, what file/line caused it, what was expected vs received. ` +
      `Do not make up details not in the page.\n`
    : `Only answer from the CURRENT PAGE content above. Do NOT use your own knowledge. If the page does not contain the specific answer, say so — do not make up file names, line numbers, error messages, or any other details that are not in the page content. `;

  let out =
    `\n\n--- CURRENT PAGE (the user is viewing this in their browser right now; it is NOT saved in their library) ---\n` +
    `Title: ${pageContext.title}\nURL: ${pageContext.url}\n\n${pageBlock}\n` +
    `--- END CURRENT PAGE ---\n` +
    guidance +
    `Attribute such claims in plain text, e.g. "according to the page you're viewing". ` +
    `NEVER use [anchor] citations for current-page content — anchors are only for library sources.`;

  if (looksLikeBuildLog(pageContext.markdown)) {
    const hl = extractLogHighlights(pageContext.markdown);
    if (hl.highlights) {
      out +=
        `\n\n--- LOG HIGHLIGHTS (error/warning lines auto-extracted from the page; NOT saved) ---\n` +
        `${hl.errorCount} error line(s), ${hl.warningCount} warning line(s) detected.\n\n${hl.highlights}\n` +
        `--- END LOG HIGHLIGHTS ---\n` +
        `When asked what failed or why, diagnose from these lines first, quoting the exact error text.`;
    }
  }
  return out;
}

async function resolvePageRepoRef(
  pageContext: PageContext,
  effectiveQuery: string,
  onStatus?: (s: string) => void
): Promise<RepoRef | null> {
  const { enterpriseGitHubUrl } = await chrome.storage.local.get(['enterpriseGitHubUrl']).catch(() => ({})) as Record<string, any>;
  let enterpriseHost: string | undefined;
  if (enterpriseGitHubUrl && typeof enterpriseGitHubUrl === 'string') {
    try { enterpriseHost = new URL(enterpriseGitHubUrl).hostname; } catch { /* ignore */ }
  }

  const directRef = parseRepoUrl(pageContext.url, enterpriseHost);
  if (directRef || !isImplementationQuestion(effectiveQuery)) return directRef;

  const linked = findRepoUrlInText(pageContext.markdown, enterpriseHost);
  const linkedRef = linked ? parseRepoUrl(linked, enterpriseHost) : null;
  if (linkedRef) {
    onStatus?.('Found the source repo — reading the code…');
    console.log('[REPO-LINK] implementation Q on non-repo page → following:', linked);
  }
  return linkedRef;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw (signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
}

function linkAbortSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const ctl = new AbortController();
  if (a.aborted) { ctl.abort(a.reason); return { signal: ctl.signal, cleanup: () => {} }; }
  if (b.aborted) { ctl.abort(b.reason); return { signal: ctl.signal, cleanup: () => {} }; }
  const onA = () => ctl.abort(a.reason);
  const onB = () => ctl.abort(b.reason);
  a.addEventListener('abort', onA, { once: true });
  b.addEventListener('abort', onB, { once: true });
  return {
    signal: ctl.signal,
    cleanup: () => {
      a.removeEventListener('abort', onA);
      b.removeEventListener('abort', onB);
    },
  };
}

async function fetchSelectedItems(
  selection: Selection,
  repoRef: RepoRef | null,
  tree: RepoTree | null,
  signal: AbortSignal
): Promise<GatheredContext> {
  throwIfAborted(signal);
  if (!selection.files.length && !selection.links.length) return { blocks: [], sources: [] };
  const items: EnrichItem[] = [
    ...(tree && repoRef ? selection.files.map(path => ({ kind: 'file' as const, path })) : []),
    ...selection.links.map(l => ({ kind: 'link' as const, url: l.url, title: l.title })),
  ];
  const gathered = await fetchWithinBudget(items, async (item, budgetSig) => {
    if (signal.aborted) return null;
    const linked = linkAbortSignals(signal, budgetSig);
    try {
      if (item.kind === 'file' && repoRef && tree) return await fetchRepoFileBlock(repoRef, tree.branch, item.path, linked.signal);
      if (item.kind === 'link') return await fetchLinkBlock(item.url, item.title, linked.signal);
      return null;
    } finally {
      linked.cleanup();
    }
  });
  throwIfAborted(signal);
  return gathered;
}

async function runEnrichmentStrategy(params: {
  strategy: 'semantic' | 'router' | 'agentic';
  effectiveQuery: string;
  repoRef: RepoRef | null;
  tree: RepoTree | null;
  linkRefs: LinkRef[];
  pageMarkdown: string;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
}): Promise<GatheredContext> {
  const { strategy, effectiveQuery, repoRef, tree, linkRefs, pageMarkdown, signal, onStatus } = params;
  throwIfAborted(signal);
  const runSemantic = async (): Promise<GatheredContext> => {
    throwIfAborted(signal);
    const selection = await selectPageContext({
      strategy: 'semantic',
      question: effectiveQuery,
      filePaths: tree ? tree.paths : [],
      links: linkRefs,
      llmChat: chatWithCustom,
      signal,
    }).catch(e => {
      if (signal.aborted) throw e;
      console.warn('[CTX] selection failed:', e);
      return { files: [], links: [] } as Selection;
    });
    return fetchSelectedItems(selection, repoRef, tree, signal);
  };

  if (strategy === 'router') {
    onStatus?.('Choosing what to open…');
    const routed = await selectPageContext({
      strategy: 'router',
      question: effectiveQuery,
      filePaths: tree ? tree.paths : [],
      links: linkRefs,
      llmChat: chatWithCustom,
      signal,
    }).catch(e => {
      if (signal.aborted) throw e;
      return { files: [], links: [] } as Selection;
    });
    return fetchSelectedItems(routed, repoRef, tree, signal);
  }
  if (strategy === 'agentic') {
    onStatus?.('Exploring the page…');
    return agenticGather({
      question: effectiveQuery, repoRef, tree, linkRefs, signal, pageMarkdown, onStatus
    }).catch(async e => {
      if (signal.aborted) throw e;
      console.warn('[CTX] agentic failed, falling back to semantic:', e);
      return runSemantic();
    });
  }
  onStatus?.('Reading relevant files & links…');
  return runSemantic();
}

async function maybeForwardCheckSameSite(
  pageUrl: string,
  effectiveQuery: string,
  signal: AbortSignal,
  onStatus?: (s: string) => void
): Promise<string> {
  let host = '';
  try { host = new URL(pageUrl).hostname.replace(/^www\./, ''); } catch { return ''; }
  const isLocalHost = !host || /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.)/.test(host) || host.endsWith('.local');
  if (isLocalHost || !questionKeywords(effectiveQuery).length || isPageMetaQuestion(effectiveQuery)) return '';

  onStatus?.(`Checking the rest of ${host}…`);
  try {
    const site = await gatherWebSnippets(effectiveQuery, { signal, restrictToHost: host, deadlineMs: 8000 });
    if (!site.context) return '';
    console.log('[FORWARD-CHECK] same-site results:', host, site.sources.length);
    return (
      `\n\n--- ELSEWHERE ON ${host} (same site the user is reading; found via a site-scoped search just now, NOT saved) ---\n` +
      `${site.context}\n--- END ---\n` +
      `The current page didn't cover this. You MAY answer from these same-site results and should point the user to the relevant page. Attribute claims in plain text to their [W#] source; do not invent anchors.`
    );
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn('[FORWARD-CHECK] failed', e);
    return '';
  }
}

function shouldCheckSameSite(
  enrich: GatheredContext,
  repoRef: RepoRef | null,
  chatWebFallback: boolean
): boolean {
  return !enrich.blocks.length && !enrich.sources.length && !repoRef && chatWebFallback;
}

export async function appendPageContextAndEnrichment(params: {
  pageContext: PageContext;
  effectiveQuery: string;
  signal: AbortSignal;
  chatWebFallback: boolean;
  onStatus?: (s: string) => void;
}): Promise<string> {
  const { pageContext, effectiveQuery, signal, chatWebFallback, onStatus } = params;
  throwIfAborted(signal);
  onStatus?.('chat.readingPage');
  let extra = buildPageBaseBlock(pageContext);

  const strategy = await getPageContextStrategy();
  throwIfAborted(signal);
  const repoRef = await resolvePageRepoRef(pageContext, effectiveQuery, onStatus);
  throwIfAborted(signal);
  const tree = repoRef
    ? await getRepoTree(repoRef, signal).catch(e => {
      if (signal.aborted) throw e;
      return null;
    })
    : null;
  throwIfAborted(signal);

  if (tree && repoRef && isStructureQuestion(effectiveQuery)) {
    const { selected, truncated } = selectTreePaths(tree.paths, effectiveQuery);
    extra += formatTreeBlock(repoRef, selected, truncated);
    console.log('[REPO-TREE] structure question — inlined paths:', selected.length, '/', tree.paths.length);
  }

  const linkRefs: LinkRef[] = harvestReferences([pageContext.markdown], {
    seenUrls: new Set([pageContext.url]), isJunk: isJunkUrl, max: 150,
  }).filter(r => r.kind === 'web' && r.anchorText).map(r => ({ url: r.url, anchorText: r.anchorText }));

  const enrich = await runEnrichmentStrategy({
    strategy, effectiveQuery, repoRef, tree, linkRefs,
    pageMarkdown: pageContext.markdown, signal, onStatus
  });
  for (const b of enrich.blocks) extra += b;
  if (enrich.sources.length) {
    console.log('[CTX] followed sources:', enrich.sources.map(s => s.url).join(', '));
  }

  throwIfAborted(signal);
  if (shouldCheckSameSite(enrich, repoRef, chatWebFallback)) {
    extra += await maybeForwardCheckSameSite(pageContext.url, effectiveQuery, signal, onStatus);
  }
  return extra;
}
