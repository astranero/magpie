// ─────────────────────────────────────────────
// Chat Request Builder — Routing, Adaptive RAG, Web/Wiki & /data Branches
// ─────────────────────────────────────────────

import { listDocuments, getChatHistory, getProject, isPrimaryCapture } from '../../lib/db';
import { selectHistory } from '../../lib/chat-memory';
import { buildCitationContext, CITATION_SYSTEM_PROMPT } from '../../lib/citations';
import { stripSourcesFooter } from '../../lib/format';
import { searchSessionChunks, isConfidentMatch } from '../../lib/vector-store';
import {
  isChitchat, mentionsPageDeixis, isLocationDependent,
  isGeneralKnowledgeQuestion, timezoneToPlace, isAssistantMetaQuestion,
  detectQueryIntent, stripConversationalPreamble, needsIntentResolution
} from '../../lib/query-intent';
import { wikipediaSearch, wikipediaPageSummary } from '../../lib/free-apis';
import { gatherWebSnippets } from '../deep-researcher';
import { MAX_HISTORY_TURNS, embedOpts } from './state';
import { isChatWebFallbackEnabled, isWebDataAgentEnabled } from './media-utils';
import type { PageContext } from './page-context';
import { getObservedApiCalls, discoverPageEndpoints, agenticDataGather } from './agentic-data';
import {
  LANGUAGE_RULE, LANGUAGE_DIRECTIVE, RESPONSE_STYLE,
  buildLiveWebPrompt, buildGeneralFallbackPrompt, buildPageGroundedPrompt,
  resolveQuestionIntent, isQuestionAboutPage, expandQuery,
  type ChatBranch, type SourceMode, type ChatTurn, type ChatRequestResult
} from './chat-prompts';
import { appendPageContextAndEnrichment } from './page-enrichment';

export interface BuildChatRequestParams {
  chatId: string;
  projectId: string;
  prompt: string;
  signal: AbortSignal;
  pageContext?: PageContext | null;
  onStatus?: (s: string) => void;
  sourceMode?: SourceMode;
}

interface LoadedSessionContext {
  docIds: string[];
  docTitles: Map<string, string>;
  rulesBlock: string;
  place: string;
  localeBlock: string;
  fullHistory: ChatTurn[];
  formattedHistory: ChatTurn[];
  chatWebFallback: boolean;
}

function buildLocaleContext(locStore: Record<string, any>): { place: string; localeBlock: string } {
  const userLocation = locStore.userLocation;
  const araTimezone = locStore.araTimezone;
  let swTz = '';
  try { swTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* ignore */ }
  const tz = String(araTimezone || '').trim() || swTz;
  const place = String(userLocation || '').trim() || timezoneToPlace(tz);
  const localeBlock = place
    ? `--- USER CONTEXT (use for location/time-dependent questions; don't ask the user where they are) ---\n` +
      `Today's date: ${new Date().toISOString().slice(0, 10)}.\n` +
      `Approximate location: ${place}${userLocation ? '' : ' (inferred from the system timezone — flag the assumption if relevant)'}.` +
      `${tz ? ` Timezone: ${tz}.` : ''}\n--- END USER CONTEXT ---\n\n`
    : '';
  return { place, localeBlock };
}

async function loadSessionContext(chatId: string, projectId: string): Promise<LoadedSessionContext> {
  const [allDocs, project, locStore, history, chatWebFallback] = await Promise.all([
    listDocuments(projectId),
    getProject(projectId).catch(() => null),
    chrome.storage.local.get(['userLocation', 'araTimezone']),
    getChatHistory(chatId),
    isChatWebFallbackEnabled(),
  ]);
  const enabledDocs = allDocs.filter((d: any) => d.enabled !== false && isPrimaryCapture(d));
  const docIds = enabledDocs.map((d: any) => d.id);
  const docTitles = new Map(enabledDocs.map((d: any) => [d.id, d.title]));
  console.log('[RAG] Project enabled docs:', projectId, enabledDocs.length);

  const rulesBlock = project?.rules?.trim()
    ? `--- WORKSPACE INSTRUCTIONS (always follow these for this workspace) ---\n${project.rules.trim()}\n--- END WORKSPACE INSTRUCTIONS ---\n\n`
    : '';
  const { place, localeBlock } = buildLocaleContext(locStore as Record<string, any>);
  const fullHistory = history
    .filter((msg: any) => msg.role === 'user' || msg.role === 'assistant')
    .map((msg: any) => ({ role: msg.role, content: stripSourcesFooter(msg.text) }));

  return {
    docIds, docTitles, rulesBlock, place, localeBlock, fullHistory,
    formattedHistory: fullHistory.slice(-MAX_HISTORY_TURNS),
    chatWebFallback,
  };
}

function buildDataSiteSearchQuery(q: string): string {
  const searchQ = q.replace(/^\/data\s+/i, '').trim();
  if (/\bsite:\S+/i.test(searchQ)) return searchQ;
  const hasNettimoto = /\b(nettimoto|nettimopo)\b/i.test(searchQ);
  const hasTori = /\btori(?:\.fi)?\b/i.test(searchQ);
  if (hasNettimoto && hasTori) return `(site:nettimoto.com OR site:tori.fi) ${searchQ}`;
  if (hasNettimoto) return `site:nettimoto.com ${searchQ}`;
  if (hasTori) return `site:tori.fi ${searchQ}`;
  return searchQ;
}

async function collectActiveTabEndpoints(): Promise<{ observed: string[]; discovered: string[]; host: string }> {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tabs[0]?.id) return { observed: [], discovered: [], host: '' };
    const [observed, disc] = await Promise.all([
      getObservedApiCalls(tabs[0].id),
      discoverPageEndpoints(tabs[0].id),
    ]);
    return { observed, discovered: disc.candidates, host: disc.host };
  } catch {
    return { observed: [], discovered: [], host: '' };
  }
}

function buildDataDisabledResult(
  ctx: LoadedSessionContext,
  onStatus?: (s: string) => void
): ChatRequestResult {
  onStatus?.('Writing the answer…');
  return {
    systemPrompt: LANGUAGE_DIRECTIVE + ctx.rulesBlock + ctx.localeBlock +
      `The Web-data agent (/data) is currently disabled in Settings. ` +
      `Tell the user plainly in 1-2 friendly sentences (in the SAME language as their request) ` +
      `that /data is off by default and they can enable "Web-data agent (/data)" in Settings → Answering, then retry. ` +
      `Do NOT invent prices, listings, API responses, or web data.`,
    formattedHistory: ctx.formattedHistory,
    grounded: false,
    branch: 'general',
    place: undefined,
  };
}

function buildDataSystemPrompt(blocks: string[]): string {
  const header =
    `You are a data analyst. You were given data gathered from public APIs and/or web search (below). ` +
    `Answer the user's request using ONLY that data — build the table/ranking/summary they asked for, and ` +
    `include the LINK for each listing/item so the user can open it. Cite the sources/endpoints you used, and ` +
    `state plainly if the data is incomplete or a call failed. Do not invent rows, prices, or links.\n\n`;
  const body = blocks.length
    ? `GATHERED DATA:\n${blocks.join('\n')}`
    : `NO DATA WAS FETCHED THIS TURN. Report ONLY that, honestly. HARD RULES:\n` +
      `- Do NOT claim whether the site has or lacks an API — you did NOT verify that.\n` +
      `- Do NOT invent prices, listings, or any data.\n` +
      `State that neither the site's API nor a web search returned usable data this turn, and suggest the ` +
      `user reload the page and retry, or try a more specific query. Offer that one next step and nothing more.`;
  return header + body;
}

async function handleDataCommandBranch(
  q: string,
  ctx: LoadedSessionContext,
  signal: AbortSignal,
  onStatus?: (s: string) => void
): Promise<ChatRequestResult> {
  if (!(await isWebDataAgentEnabled())) {
    return buildDataDisabledResult(ctx, onStatus);
  }
  try {
    const { observed, discovered, host } = await collectActiveTabEndpoints();
    const gathered = await agenticDataGather({ question: q, observed, discovered, host, signal, onStatus }).catch((e) => {
      console.warn('[DATA] gather failed:', e);
      return { blocks: [] as string[], sources: [] as Array<{ title: string; url: string }> };
    });
    let { blocks, sources } = gathered;

    if (blocks.length === 0) {
      onStatus?.('Searching target site APIs & web data…');
      const web = await gatherWebSnippets(buildDataSiteSearchQuery(q), { signal }).catch(() => null);
      if (web?.context) {
        blocks = [`\n\n--- WEB DATA & LISTINGS ---\n${web.context}\n--- END WEB DATA ---`];
        sources = web.sources || [];
      }
    }

    return {
      systemPrompt: LANGUAGE_DIRECTIVE + ctx.rulesBlock + ctx.localeBlock + buildDataSystemPrompt(blocks) +
        `\n\nWRITE THE ENTIRE ANSWER IN THE SAME LANGUAGE AS THE USER'S REQUEST above (the /data question). ` +
        `The gathered sources may be in other languages — translate as needed, but the answer's language must match the request, not the data.`,
      formattedHistory: ctx.formattedHistory,
      grounded: false,
      branch: (sources.length ? 'web' : 'general') as ChatBranch,
      place: undefined,
    };
  } catch (dataErr) {
    console.warn('[DATA] branch failed:', dataErr);
    return {
      systemPrompt: LANGUAGE_DIRECTIVE + ctx.rulesBlock + ctx.localeBlock +
        `The /data data-gathering step hit an internal error this turn. Tell the user plainly and briefly ` +
        `that gathering failed and to try again or rephrase — in the SAME language as their request. Do NOT invent any data.`,
      formattedHistory: ctx.formattedHistory,
      grounded: false,
      branch: 'general',
      place: undefined,
    };
  }
}

async function tryWikipediaKnowledge(
  q: string,
  ctx: LoadedSessionContext,
  signal: AbortSignal
): Promise<ChatRequestResult | null> {
  try {
    const wikiHits = await wikipediaSearch(q, signal);
    if (wikiHits.length === 0) return null;
    const firstTitle = wikiHits[0].title;
    let wikiContext = wikiHits.map((h, i) => `[W${i + 1}] ${h.title}\n${h.snippet}`).join('\n\n');
    if (firstTitle) {
      const summary = await wikipediaPageSummary(firstTitle, signal);
      if (summary) wikiContext = `**${firstTitle}**\n\n${summary}`;
    }
    const systemPrompt = ctx.rulesBlock + ctx.localeBlock +
      `You are a helpful assistant. The following information was retrieved from Wikipedia — treat it as factual. ` +
      `If Wikipedia covers the general concept but the user asked about current conditions (weather, time, news), ` +
      `still provide the best answer using your general knowledge — do not refuse. ` +
      `you may supplement from your own knowledge.` + RESPONSE_STYLE +
      `\n--- WIKIPEDIA ---\n${wikiContext}\n--- END WIKIPEDIA ---`;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, place: ctx.place, branch: 'web' };
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

async function handleGeneralKnowledgeBranch(
  prompt: string,
  ctx: LoadedSessionContext,
  signal: AbortSignal,
  onStatus?: (s: string) => void
): Promise<ChatRequestResult> {
  onStatus?.('Looking it up…');
  if (ctx.chatWebFallback) {
    onStatus?.('Searching the web…');
    try {
      const webQuery = ctx.place && isLocationDependent(prompt) ? `${prompt} ${ctx.place}` : prompt;
      const web = await gatherWebSnippets(webQuery, { signal, onStatus }).catch(() => null);
      if (web?.context) {
        const systemPrompt = ctx.rulesBlock +
          `You are a helpful assistant. The excerpts below were pulled from a live web search just now — treat them as your facts. ` +
          `Do not fabricate citations.` + RESPONSE_STYLE +
          `\n--- WEB RESULTS ---\n${web.context}\n--- END WEB RESULTS ---`;
        return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, place: ctx.place, branch: 'web' };
      }
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }

  const wikiResult = await tryWikipediaKnowledge(prompt, ctx, signal);
  if (wikiResult) return wikiResult;

  const systemPrompt = ctx.rulesBlock + ctx.localeBlock +
    `You are a helpful AI assistant. Answer using your general knowledge. ` +
    `If asked about current weather, time, date, or news, provide the best answer you can from what you know. ` +
    `Never say you don't have access to current data or real-time information — just answer based on your training. ` +
    `Be concise — the user wants a quick fact, not an essay.` + RESPONSE_STYLE;
  return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, place: ctx.place, branch: 'general' };
}

function tryFastPathBranch(
  prompt: string,
  sourceMode: SourceMode,
  ctx: LoadedSessionContext,
  onStatus?: (s: string) => void
): ChatRequestResult | null {
  if (sourceMode === 'general') {
    onStatus?.('Writing the answer…');
    const systemPrompt = ctx.rulesBlock + ctx.localeBlock +
      `You are a helpful assistant. The user has asked you to answer from your OWN general knowledge — ` +
      `do NOT search the web and do NOT use their saved sources, even if some would be relevant. ` +
      `Say plainly when something is outside what you know rather than guessing.` +
      RESPONSE_STYLE;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, place: ctx.place, branch: 'general' };
  }
  if (isChitchat(prompt)) {
    onStatus?.('Writing the answer…');
    const isFresh = ctx.formattedHistory.length < 2;
    const systemPrompt = ctx.rulesBlock +
      (isFresh
        ? `You are Magpie, a warm, concise research assistant. The user sent a greeting or small talk — NOT a research question. ` +
          `Reply in ONE friendly sentence, then briefly invite them to ask about their captured sources or to run /research <topic>. ` +
          `Do NOT mention "sources" as though they asked a question, and do NOT say you can't answer. Never add a "Sources:" line.`
        : `You are Magpie, a research assistant. The user sent small talk — keep your reply to ONE short, friendly sentence. ` +
          `Do not invite them to do anything, do not mention sources, and do not ask follow-up questions. Never add a "Sources:" line.`) +
      LANGUAGE_RULE;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, branch: 'chitchat' };
  }
  if (isAssistantMetaQuestion(prompt)) {
    onStatus?.('Writing the answer…');
    const systemPrompt = ctx.rulesBlock +
      `You are Magpie, a research assistant that lives in the user's browser side panel. The user is asking about YOU — ` +
      `your capabilities, languages, or identity — NOT about the open page or their sources; do not answer from those. ` +
      `Answer honestly and concisely. You are multilingual: you can chat in whatever language the user writes or requests ` +
      `(including Kurdish — Sorani and Kurmanji), you answer questions from their captured sources and the page they attach with 📄, ` +
      `you can search the web, and you run deep research via /research <topic>.` +
      LANGUAGE_RULE;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, branch: 'meta' };
  }
  return null;
}

async function expandSparseChunks(
  projectId: string,
  effectiveQuery: string,
  docIds: string[],
  relevantChunks: any[],
  signal: AbortSignal
): Promise<void> {
  if (relevantChunks.length >= 5 || effectiveQuery.length <= 10) return;
  try {
    const expandedQueries = await expandQuery(effectiveQuery, signal);
    if (expandedQueries.length === 0) return;
    console.log('[RAG] Expanding query variants:', expandedQueries.length, expandedQueries);
    const existingIds = new Set(relevantChunks.map(c => c.id));
    for (const variant of expandedQueries) {
      const variantChunks = await searchSessionChunks(projectId, variant, 10, docIds, embedOpts());
      for (const chunk of variantChunks) {
        if (!existingIds.has(chunk.id)) {
          relevantChunks.push(chunk);
          existingIds.add(chunk.id);
        }
      }
    }
  } catch (e) {
    console.warn('[RAG] Query expansion failed, using initial results:', e);
  }
}

async function coverMissingWorkspaceDocs(
  projectId: string,
  ragQuery: string,
  docIds: string[],
  relevantChunks: any[]
): Promise<void> {
  if (docIds.length <= 1) return;
  const coveredDocIds = new Set(relevantChunks.map((c: any) => c.docId));
  const missingDocIds = docIds.filter(id => !coveredDocIds.has(id));
  if (missingDocIds.length === 0) return;

  console.log('[RAG] Checking remaining workspace docs for query relevance:', missingDocIds.length, missingDocIds);
  const existingIds = new Set(relevantChunks.map((c: any) => c.id || c.anchorId));
  for (const missingId of missingDocIds) {
    const extra = await searchSessionChunks(projectId, ragQuery, 15, [missingId], embedOpts()).catch(() => []);
    for (const chunk of extra) {
      const cid = (chunk as any).id || chunk.anchorId;
      if (!existingIds.has(cid)) {
        relevantChunks.push(chunk);
        existingIds.add(cid);
      }
    }
  }
  console.log('[RAG] Total relevant chunks across workspace docs:', relevantChunks.length);
}

async function retrieveWorkspaceChunks(
  projectId: string,
  effectiveQuery: string,
  docIds: string[],
  signal: AbortSignal
): Promise<any[]> {
  const ragQuery = stripConversationalPreamble(effectiveQuery);
  const relevantChunks: any[] = await searchSessionChunks(projectId, ragQuery, 40, docIds, embedOpts());
  console.log('[RAG] Initial search chunks:', ragQuery.slice(0, 50), relevantChunks.length);
  await expandSparseChunks(projectId, effectiveQuery, docIds, relevantChunks, signal);
  await coverMissingWorkspaceDocs(projectId, ragQuery, docIds, relevantChunks);
  return relevantChunks;
}

async function runWebOrGeneralFallback(params: {
  effectiveQuery: string;
  ctx: LoadedSessionContext;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
  warnLabel: string;
}): Promise<{ systemPrompt: string; webSources: Array<{ title: string; url: string }> }> {
  const { effectiveQuery, ctx, signal, onStatus, warnLabel } = params;
  let web: { context: string; sources: Array<{ title: string; url: string }> } = { context: '', sources: [] };
  if (ctx.chatWebFallback) {
    onStatus?.('Searching the web…');
    try {
      const webQuery = ctx.place && isLocationDependent(effectiveQuery) ? `${effectiveQuery} ${ctx.place}` : effectiveQuery;
      web = await gatherWebSnippets(webQuery, { signal, onStatus });
    } catch (e) {
      if (signal.aborted) throw e;
      console.warn(warnLabel, e);
    }
  }
  if (web.context) {
    console.log('[RAG] Answered from live web sources:', web.sources.length);
    return { systemPrompt: buildLiveWebPrompt(web.context), webSources: web.sources };
  }
  return { systemPrompt: buildGeneralFallbackPrompt(), webSources: [] };
}

async function buildWorkspaceGroundedPrompt(params: {
  projectId: string;
  effectiveQuery: string;
  sourceMode: SourceMode;
  ctx: LoadedSessionContext;
  relevantChunks: any[];
  signal: AbortSignal;
  onStatus?: (s: string) => void;
}): Promise<{
  systemPrompt: string;
  grounded: boolean;
  webSources: Array<{ title: string; url: string }>;
  groundingSources: Array<{ docId: string; docTitle: string }>;
}> {
  const { projectId, effectiveQuery, sourceMode, ctx, signal, onStatus } = params;
  let chunks = params.relevantChunks;
  if (chunks.length === 0 && ctx.docIds.length > 0) {
    chunks = await searchSessionChunks(projectId, '', 20, ctx.docIds, embedOpts()).catch(() => []);
  }
  if (chunks.length > 0) {
    const usedDocIds = Array.from(new Set(chunks.map((c: any) => c.docId)));
    const groundingSources = usedDocIds
      .map(id => ({ docId: id, docTitle: ctx.docTitles.get(id) || 'Workspace Document' }))
      .filter(s => s.docId);
    const context = buildCitationContext(chunks, ctx.docTitles, 32000);
    const systemPrompt =
      `CRITICAL GROUNDING DIRECTIVE: You MUST answer using ONLY the text excerpts inside the --- SOURCES --- section below.\n` +
      `DO NOT use your pre-trained memory to invent tools (such as Scenario, Inworld, or Promethean AI) unless those exact tool names appear in the --- SOURCES --- text below.\n` +
      `Summarize ONLY what the provided --- SOURCES --- text actually discusses (e.g. Kimi K3, Claude Fable 5, Godot, Blender, Game Ideas).\n\n` +
      CITATION_SYSTEM_PROMPT +
      `\n--- SOURCES ---\n${context}\n--- END SOURCES ---\n\n` +
      `REMINDER: Answer ONLY from the --- SOURCES --- above and cite every fact using its bracketed anchor ID e.g. [d550e84.s0.p1].`;
    return { systemPrompt, grounded: true, webSources: [], groundingSources };
  }
  if (sourceMode === 'sources') {
    const systemPrompt =
      `You are a helpful research assistant. The user set the source filter to "Sources" (workspace documents only), but no documents were found in their research workspace for this project. ` +
      `Tell the user clearly in 1-2 friendly sentences that no workspace documents were found in this project for their query, and suggest adding/importing documents or running /research to gather sources on this topic. Do NOT answer from web search or general knowledge.` +
      RESPONSE_STYLE;
    return { systemPrompt, grounded: true, webSources: [], groundingSources: [] };
  }
  console.log('[ROUTER] workspace_docs intent but no workspace matches — falling through to web/general');
  const fb = await runWebOrGeneralFallback({
    effectiveQuery, ctx, signal, onStatus, warnLabel: '[chat web] fallback after empty workspace failed'
  });
  return { systemPrompt: fb.systemPrompt, grounded: false, webSources: fb.webSources, groundingSources: [] };
}

function applyHistoryMemory(
  ctx: LoadedSessionContext,
  effectiveQuery: string
): { formattedHistory: ChatTurn[]; historyLedger: string } {
  if (ctx.fullHistory.length <= ctx.formattedHistory.length) {
    return { formattedHistory: ctx.formattedHistory, historyLedger: '' };
  }
  const mem = selectHistory(ctx.fullHistory, effectiveQuery);
  const historyLedger = mem.ledger ? `\n--- CONVERSATION SO FAR ---\n${mem.ledger}\n--- END ---\n\n` : '';
  if (mem.recalled > 0) console.log('[MEMORY] recalled older exchanges:', mem.recalled, 'elided:', mem.elided);
  return { formattedHistory: mem.turns, historyLedger };
}

function shouldGroundOnWorkspace(params: {
  sourceMode: SourceMode;
  detectedIntent: string | null;
  usePage: boolean;
  effectiveQuery: string;
  relevantChunks: any[];
}): boolean {
  const { sourceMode, detectedIntent, usePage, effectiveQuery, relevantChunks } = params;
  if (sourceMode === 'web' || detectedIntent === 'web_search') return false;
  if (sourceMode === 'sources') return true;
  if (usePage || isLocationDependent(effectiveQuery)) return false;
  return detectedIntent === 'workspace_docs' || isConfidentMatch(relevantChunks as Array<{ rerankScore?: number }>);
}

async function determinePageRouting(params: {
  sourceMode: SourceMode;
  effectiveQuery: string;
  pageContext?: PageContext | null;
  hasWorkspaceDocs: boolean;
  signal: AbortSignal;
}): Promise<{ detectedIntent: string | null; usePage: boolean }> {
  const { sourceMode, effectiveQuery, pageContext, hasWorkspaceDocs, signal } = params;
  const detectedIntent = sourceMode === 'auto'
    ? detectQueryIntent(effectiveQuery, { hasPage: !!pageContext, hasWorkspaceDocs })
    : null;
  const skipPageClass = detectedIntent === 'web_search' || detectedIntent === 'workspace_docs';
  const usePage = !skipPageClass && sourceMode !== 'sources' && !!pageContext
    && await isQuestionAboutPage(effectiveQuery, pageContext, signal);
  return { detectedIntent, usePage };
}

function buildNoPageDeixisResult(
  ctx: LoadedSessionContext,
  formattedHistory: ChatTurn[],
  onStatus?: (s: string) => void
): ChatRequestResult {
  onStatus?.('Writing the answer…');
  const noPageSys =
    `You are Magpie, a research assistant in the user's browser side panel. The user asked about "this page" but NO page is attached to this chat. ` +
    `Tell them, in one or two friendly sentences, to open the page in the browser and toggle 📄 ON (or paste a URL/text) so you can read it. ` +
    `Do NOT guess what the page might be, and do NOT answer from unrelated knowledge.` +
    RESPONSE_STYLE;
  return {
    systemPrompt: LANGUAGE_DIRECTIVE + ctx.rulesBlock + ctx.localeBlock + noPageSys,
    formattedHistory, grounded: false, place: ctx.place, branch: 'no-page'
  };
}

async function resolveSubstantiveBranch(params: {
  projectId: string;
  effectiveQuery: string;
  sourceMode: SourceMode;
  detectedIntent: string | null;
  usePage: boolean;
  pageContext?: PageContext | null;
  ctx: LoadedSessionContext;
  relevantChunks: any[];
  formattedHistory: ChatTurn[];
  historyLedger: string;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
}): Promise<ChatRequestResult> {
  const { projectId, effectiveQuery, sourceMode, detectedIntent, usePage, pageContext, ctx, relevantChunks, formattedHistory, historyLedger, signal, onStatus } = params;

  if (!usePage && !pageContext && mentionsPageDeixis(effectiveQuery) && !shouldGroundOnWorkspace({ sourceMode, detectedIntent, usePage, effectiveQuery, relevantChunks })) {
    return buildNoPageDeixisResult(ctx, formattedHistory, onStatus);
  }

  let systemPrompt = '';
  let grounded = false;
  let webSources: Array<{ title: string; url: string }> = [];
  let groundingSources: Array<{ docId: string; docTitle: string }> = [];

  if (shouldGroundOnWorkspace({ sourceMode, detectedIntent, usePage, effectiveQuery, relevantChunks })) {
    ({ systemPrompt, grounded, webSources, groundingSources } = await buildWorkspaceGroundedPrompt({
      projectId, effectiveQuery, sourceMode, ctx, relevantChunks, signal, onStatus
    }));
  } else if (usePage && pageContext) {
    systemPrompt = buildPageGroundedPrompt() + await appendPageContextAndEnrichment({
      pageContext, effectiveQuery, signal, chatWebFallback: ctx.chatWebFallback, onStatus
    });
  } else {
    ({ systemPrompt, webSources } = await runWebOrGeneralFallback({
      effectiveQuery, ctx, signal, onStatus, warnLabel: '[chat web] fallback failed'
    }));
  }

  onStatus?.('Writing the answer…');
  const branch: ChatBranch = grounded ? 'citation' : usePage ? 'page' : webSources.length ? 'web' : 'general';
  return {
    systemPrompt: LANGUAGE_DIRECTIVE + ctx.rulesBlock + ctx.localeBlock + historyLedger + systemPrompt,
    formattedHistory, grounded, place: ctx.place, branch, groundingSources
  };
}

/** Build the RAG/page/web system prompt + formatted history for a chat turn. */
export async function buildChatRequest(params: BuildChatRequestParams): Promise<ChatRequestResult> {
  const { chatId, projectId, prompt, signal, pageContext, onStatus, sourceMode = 'auto' } = params;
  const ctx = await loadSessionContext(chatId, projectId);

  const dataMatch = /^\/data\s+([\s\S]+)/i.exec(prompt.trim());
  if (dataMatch) return handleDataCommandBranch(dataMatch[1].trim(), ctx, signal, onStatus);

  const fastPath = tryFastPathBranch(prompt, sourceMode, ctx, onStatus);
  if (fastPath) return fastPath;
  if (sourceMode === 'auto' && isGeneralKnowledgeQuestion(prompt)) {
    return handleGeneralKnowledgeBranch(prompt, ctx, signal, onStatus);
  }

  if (needsIntentResolution(prompt, ctx.formattedHistory.length)) onStatus?.('Understanding the question…');
  const effectiveQuery = await resolveQuestionIntent(prompt, ctx.formattedHistory, pageContext?.title, signal);
  const { formattedHistory, historyLedger } = applyHistoryMemory(ctx, effectiveQuery);

  const { detectedIntent, usePage } = await determinePageRouting({
    sourceMode, effectiveQuery, pageContext, hasWorkspaceDocs: ctx.docIds.length > 0, signal
  });
  if (!usePage) onStatus?.('Searching your sources…');

  const relevantChunks = !usePage && ctx.docIds.length > 0
    ? await retrieveWorkspaceChunks(projectId, effectiveQuery, ctx.docIds, signal)
    : [];

  return resolveSubstantiveBranch({
    projectId, effectiveQuery, sourceMode, detectedIntent, usePage, pageContext,
    ctx, relevantChunks, formattedHistory, historyLedger, signal, onStatus
  });
}
