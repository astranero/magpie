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
import { isChatWebFallbackEnabled } from './media-utils';
import type { PageContext } from './page-context';
import { handleDataCommandBranch } from './chat-request-data';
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

const MAX_MISSING_DOCS_FALLBACK = 12;

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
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
    onStatus?.('chat.searchingWeb');
    try {
      const webQuery = ctx.place && isLocationDependent(prompt) ? `${prompt} ${ctx.place}` : prompt;
      const web = await gatherWebSnippets(webQuery, { signal, onStatus });
      throwIfAborted(signal);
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
    onStatus?.('chat.writingAnswer');
    const systemPrompt = ctx.rulesBlock + ctx.localeBlock +
      `You are a helpful assistant. The user has asked you to answer from your OWN general knowledge — ` +
      `do NOT search the web and do NOT use their saved sources, even if some would be relevant. ` +
      `Say plainly when something is outside what you know rather than guessing.` +
      RESPONSE_STYLE;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, place: ctx.place, branch: 'general' };
  }
  if (isChitchat(prompt)) {
    onStatus?.('chat.writingAnswer');
    const isFresh = ctx.formattedHistory.length < 2;
    const systemPrompt = ctx.rulesBlock +
      (isFresh
        ? `You are Vesper, a warm, concise research assistant. The user sent a greeting or small talk — NOT a research question. ` +
          `Reply in ONE friendly sentence, then briefly invite them to ask about their captured sources or to run /research <topic>. ` +
          `Do NOT mention "sources" as though they asked a question, and do NOT say you can't answer. Never add a "Sources:" line.`
        : `You are Vesper, a research assistant. The user sent small talk — keep your reply to ONE short, friendly sentence. ` +
          `Do not invite them to do anything, do not mention sources, and do not ask follow-up questions. Never add a "Sources:" line.`) +
      LANGUAGE_RULE;
    return { systemPrompt: LANGUAGE_DIRECTIVE + systemPrompt, formattedHistory: ctx.formattedHistory, grounded: false, branch: 'chitchat' };
  }
  if (isAssistantMetaQuestion(prompt)) {
    onStatus?.('chat.writingAnswer');
    const systemPrompt = ctx.rulesBlock +
      `You are Vesper, a research assistant that lives in the user's browser side panel. The user is asking about YOU — ` +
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
    throwIfAborted(signal);
    if (expandedQueries.length === 0) return;
    console.log('[RAG] Expanding query variants:', expandedQueries.length, expandedQueries);
    const existingIds = new Set(relevantChunks.map(c => c.id));
    for (const variant of expandedQueries) {
      throwIfAborted(signal);
      const variantChunks = await searchSessionChunks(projectId, variant, 10, docIds, embedOpts());
      throwIfAborted(signal);
      for (const chunk of variantChunks) {
        if (!existingIds.has(chunk.id)) {
          relevantChunks.push(chunk);
          existingIds.add(chunk.id);
        }
      }
    }
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn('[RAG] Query expansion failed, using initial results:', e);
  }
}

async function coverMissingWorkspaceDocs(
  projectId: string,
  ragQuery: string,
  docIds: string[],
  relevantChunks: any[],
  signal: AbortSignal
): Promise<void> {
  if (docIds.length <= 1) return;
  const coveredDocIds = new Set(relevantChunks.map((c: any) => c.docId));
  const missingDocIds = docIds.filter(id => !coveredDocIds.has(id)).slice(0, MAX_MISSING_DOCS_FALLBACK);
  if (missingDocIds.length === 0) return;

  throwIfAborted(signal);
  console.log('[RAG] Checking remaining workspace docs for query relevance:', missingDocIds.length, missingDocIds);
  const limit = Math.min(20, missingDocIds.length * 5);
  const extra = await searchSessionChunks(projectId, ragQuery, limit, missingDocIds, embedOpts()).catch(() => []);
  throwIfAborted(signal);
  const existingIds = new Set(relevantChunks.map((c: any) => c.id || c.anchorId));
  for (const chunk of extra) {
    const cid = (chunk as any).id || chunk.anchorId;
    if (!existingIds.has(cid)) {
      relevantChunks.push(chunk);
      existingIds.add(cid);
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
  throwIfAborted(signal);
  const ragQuery = stripConversationalPreamble(effectiveQuery);
  const relevantChunks: any[] = await searchSessionChunks(projectId, ragQuery, 40, docIds, embedOpts());
  throwIfAborted(signal);
  console.log('[RAG] Initial search chunks:', ragQuery.slice(0, 50), relevantChunks.length);
  await expandSparseChunks(projectId, effectiveQuery, docIds, relevantChunks, signal);
  await coverMissingWorkspaceDocs(projectId, ragQuery, docIds, relevantChunks, signal);
  return relevantChunks;
}

async function runWebOrGeneralFallback(params: {
  effectiveQuery: string;
  ctx: LoadedSessionContext;
  signal: AbortSignal;
  onStatus?: (s: string) => void;
  warnLabel: string;
  forceWeb?: boolean;
}): Promise<{ systemPrompt: string; webSources: Array<{ title: string; url: string }> }> {
  const { effectiveQuery, ctx, signal, onStatus, warnLabel, forceWeb } = params;
  let web: { context: string; sources: Array<{ title: string; url: string }> } = { context: '', sources: [] };
  if (forceWeb || ctx.chatWebFallback) {
    onStatus?.('chat.searchingWeb');
    try {
      const webQuery = ctx.place && isLocationDependent(effectiveQuery) ? `${effectiveQuery} ${ctx.place}` : effectiveQuery;
      web = await gatherWebSnippets(webQuery, { signal, onStatus });
      throwIfAborted(signal);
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
  const usePage = !skipPageClass && sourceMode !== 'sources' && sourceMode !== 'web' && !!pageContext
    && await isQuestionAboutPage(effectiveQuery, pageContext, signal);
  return { detectedIntent, usePage };
}

function buildNoPageDeixisResult(
  ctx: LoadedSessionContext,
  formattedHistory: ChatTurn[],
  onStatus?: (s: string) => void
): ChatRequestResult {
  onStatus?.('chat.writingAnswer');
  const noPageSys =
    `You are Vesper, a research assistant in the user's browser side panel. The user asked about "this page" but NO page is attached to this chat. ` +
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

  if (sourceMode !== 'web' && !usePage && !pageContext && mentionsPageDeixis(effectiveQuery) && !shouldGroundOnWorkspace({ sourceMode, detectedIntent, usePage, effectiveQuery, relevantChunks })) {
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
      effectiveQuery, ctx, signal, onStatus, warnLabel: '[chat web] fallback failed',
      forceWeb: sourceMode === 'web',
    }));
  }

  onStatus?.('chat.writingAnswer');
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
  const skipWorkspace = usePage || sourceMode === 'web' || detectedIntent === 'web_search';
  if (!skipWorkspace) onStatus?.('chat.searchingSources');

  const relevantChunks = !skipWorkspace && ctx.docIds.length > 0
    ? await retrieveWorkspaceChunks(projectId, effectiveQuery, ctx.docIds, signal)
    : [];

  return resolveSubstantiveBranch({
    projectId, effectiveQuery, sourceMode, detectedIntent, usePage, pageContext,
    ctx, relevantChunks, formattedHistory, historyLedger, signal, onStatus
  });
}
