// ─────────────────────────────────────────────
// Chat Prompt Constants, Intent Helpers & Query Expansion
// ─────────────────────────────────────────────

import { getProviderSettings, buildProviderHeaders, chatWithCustom } from '../llm-client';
import {
  needsIntentResolution, formatHistoryForIntent, isLocationDependent,
  isAssistantMetaQuestion, mentionsPageDeixis, isPageMetaQuestion
} from '../../lib/query-intent';
import { INTENT_LLM_TIMEOUT_MS, deadlineSignal, withTimeout } from './state';
import { classificationModel } from './media-utils';
import { wrapUntrustedContent } from '../../lib/prompt-guard';
import type { PageContext } from './page-context';

/** Which pipeline produced the turn's system prompt. */
export type ChatBranch = 'chitchat' | 'meta' | 'no-page' | 'citation' | 'page' | 'web' | 'general';

/**
 * Where an answer may come from, when the user says rather than the router
 * guesses. 'auto' is the existing routing, unchanged.
 */
export type SourceMode = 'auto' | 'sources' | 'web' | 'general';

export interface ChatTurn {
  role: string;
  content: string;
}

export interface ChatRequestResult {
  systemPrompt: string;
  formattedHistory: ChatTurn[];
  grounded: boolean;
  place?: string;
  branch: ChatBranch;
  groundingSources?: Array<{ docId: string; docTitle: string }>;
}

export const LANGUAGE_RULE =
  ` ALWAYS write your answer in the language of the user's latest message — or the language they explicitly ask for — ` +
  `even when the sources, page, or these instructions are in another language. Never claim you cannot chat in a language you can write.`;

export const LANGUAGE_DIRECTIVE =
  `LANGUAGE: reply in the SAME language as the user's latest message. This overrides the language of the page, the sources, and these instructions. Never apologise for or comment on the language.\n\n`;

export const RESPONSE_STYLE =
  `\nRESPONSE STYLE — write for a busy reader in a narrow side panel. Prioritise SCANNABILITY:\n` +
  `• Lead with the answer. NO preamble, no "Certainly!/Great question!", no sycophancy, no closing summary or "if you want, I can…" offers.\n` +
  `• Use REAL Markdown, always: '## ' for section headings (not bold-as-heading, not plain lines), '- ' for bullet lists, '1. ' for ordered steps, '**bold**' for the key term at the start of a bullet, and Markdown tables for comparisons. Put a blank line between every heading, paragraph and list.\n` +
  `• Keep paragraphs to 1-3 short sentences. Break anything longer into bullets. Never write a wall of text.\n` +
  `• Plain, concrete language — "it's 19°C, feels like 13°", not "the temperature is considered cold". Define a term in a half-sentence the first time; don't assume nor over-explain.\n` +
  `• Match length to the ask: a definition = 2-4 sentences; a list question = a tight bulleted list; a comparison = a table. Answer only what was asked.\n` +
  `• FAIL FAST: if the sources/page don't contain what's needed, say so in ONE line — never guess persuasively.\n` +
  `• When fixing an error, name the ROOT CAUSE before the fix.\n` +
  `• Do NOT end with a "Sources:" line or a list of URLs — the app shows sources separately.\n` +
  `•${LANGUAGE_RULE}`;

export function buildLiveWebPrompt(webContext: string): string {
  const framedWeb = wrapUntrustedContent('WEB_RESULTS', webContext);
  return (
    `You are a friendly, knowledgeable assistant. The excerpts below were pulled from a live web search just now — treat them as your facts. ` +
    `Answer the way a sharp, helpful friend would: lead with the direct answer in natural, plain language, then just enough detail — no more. ` +
    `Do NOT clutter the prose with [W#] tags or "per [W2]" — the sources are already shown as links below; reference one inline only if it genuinely adds clarity. ` +
    `Use only what the excerpts support; if they don't actually answer the question, say so plainly rather than padding. ` +
    `Do NOT end your reply with a "Sources:" line or a list of URLs — the app shows sources separately.` +
    RESPONSE_STYLE +
    `\n--- WEB RESULTS ---\n${framedWeb}\n--- END WEB RESULTS ---`
  );
}

export function buildGeneralFallbackPrompt(): string {
  return (
    `You are a helpful AI assistant. No relevant documents were found in the user's research workspace for this question. ` +
    `Answer using your general knowledge. DO NOT generate fake bracket citations, anchor IDs, or simulated reference tags (e.g. [yt-corp-...], [source-1]) because no source documents were used for this answer.` +
    RESPONSE_STYLE
  );
}

export function buildPageGroundedPrompt(): string {
  return (
    `You are a helpful research assistant. Answer using the CURRENT PAGE the user is viewing (provided below). ` +
    `The page is your source of FACTS about this specific item. Do NOT invent citations. ` +
    `When the user asks for an ASSESSMENT, comparison or recommendation — "is this any good?", "is it reliable?", "how does it compare?" — the page cannot contain the answer by its nature. Do NOT refuse. Read the page's facts (model, year, mileage, price, specs), then combine them with your own knowledge of that product, market or subject to give a real opinion. Make clear which parts come from the page and which from your general knowledge, and say plainly when something is outside what you know. ` +
    `Only say "the page doesn't cover this" when the user asked for a FACT the page genuinely lacks. ` +
    `Do NOT end your reply with a "Sources:" line or list of URLs — sources are shown separately by the app.` +
    RESPONSE_STYLE
  );
}

/**
 * Rewrite a context-dependent question ("how to use it?") into a standalone
 * one using the recent conversation + the page being discussed.
 */
export async function resolveQuestionIntent(
  prompt: string,
  formattedHistory: ChatTurn[],
  pageTitle: string | undefined,
  signal: AbortSignal
): Promise<string> {
  if (!needsIntentResolution(prompt, formattedHistory.length)) return prompt;
  try {
    const sys = `Rewrite the user's latest message as ONE standalone, search-friendly question. Resolve pronouns and references ("it", "this page", "the skill") using the conversation${pageTitle ? ' and the page they are viewing' : ''}. Keep the user's intent exactly — do not answer, broaden, or narrow it. Keep the SAME language as the user's message. Return ONLY the rewritten question.`;
    const user = `${pageTitle ? `Page being viewed: ${pageTitle}\n\n` : ''}Conversation:\n${formatHistoryForIntent(formattedHistory)}\n\nLatest message: ${prompt}`;
    const rewritten = (await withTimeout(
      chatWithCustom(sys, [], user, signal, await classificationModel()),
      INTENT_LLM_TIMEOUT_MS,
      'intent resolution'
    )).trim().replace(/^["']|["']$/g, '').split('\n')[0].trim();
    if (rewritten.length > 5 && rewritten.length < 300) {
      console.log('[INTENT] rewritten:', prompt.slice(0, 60), '→', rewritten.slice(0, 80));
      return rewritten;
    }
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn('[INTENT] rewrite failed — using raw question', e);
  }
  return prompt;
}

const pageRelevanceCache = new Map<string, { val: boolean; ts: number }>();
const PAGE_RELEVANCE_TTL_MS = 5 * 60 * 1000;

/**
 * Intent router for an attached page (📄 ON): is this question actually ABOUT
 * the page, or an unrelated general question?
 */
export async function isQuestionAboutPage(q: string, page: PageContext, signal: AbortSignal): Promise<boolean> {
  if (isLocationDependent(q)) return false;
  if (isAssistantMetaQuestion(q)) return false;
  if (mentionsPageDeixis(q) || isPageMetaQuestion(q)) return true;

  const key = `${page.url}::${q.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160)}`;
  const cached = pageRelevanceCache.get(key);
  if (cached && Date.now() - cached.ts < PAGE_RELEVANCE_TTL_MS) return cached.val;

  try {
    const sys =
      `You are an intent router. The user has a web page open titled "${page.title}". ` +
      `Decide: is the user's question asking about THIS SPECIFIC PAGE or its content? ` +
      `\nRules:\n` +
      `- PAGE = the user wants info FROM or ABOUT this specific page (e.g. "summarize this", "what does it say about X", "how much does it cost")\n` +
      `- OTHER = the user is asking a general/broad question that happens to share a topic with the page. ` +
      `Sharing a keyword is NOT enough — "what do youtubers say about AI" on an AI page is OTHER because it asks about youtubers in general, not this page.\n` +
      `- Broad research requests ("create a report", "find out everything", "what are the best tools") are ALWAYS OTHER.\n` +
      `- Questions about other people's opinions, external reviews, or third-party content are ALWAYS OTHER.\n` +
      `Reply with exactly one word: PAGE or OTHER.`;
    const ans = await withTimeout(
      chatWithCustom(sys, [], q, signal, await classificationModel()),
      INTENT_LLM_TIMEOUT_MS,
      'page relevance check'
    );
    const val = /\bPAGE\b/i.test(ans) && !/\bOTHER\b/i.test(ans);
    if (pageRelevanceCache.size > 200) pageRelevanceCache.clear();
    pageRelevanceCache.set(key, { val, ts: Date.now() });
    return val;
  } catch (e) {
    if (signal.aborted) throw e;
    return false;
  }
}

/**
 * Use the LLM to expand a user query into 2-3 search reformulations.
 */
export async function expandQuery(userQuery: string, signal: AbortSignal): Promise<string[]> {
  const { apiKey, endpoint, model, isCopilot } = await getProviderSettings();
  if (!endpoint || !model) return [];

  const headers = buildProviderHeaders(apiKey, !!isCopilot);
  const { signal: timedSignal, done } = deadlineSignal(signal, INTENT_LLM_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: timedSignal,
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: `Generate exactly 3 alternative search queries for finding relevant information about: "${userQuery}"

Rules:
- Fix any spelling mistakes in the original query
- Use synonyms and related terms
- Rephrase from different angles
- Keep each query short (under 10 words)
- Keep the SAME language as the original query (do not translate to English)
- Output ONLY the 3 queries, one per line, no numbering, no explanation`
        }],
        temperature: 0.3,
        max_tokens: 150
      })
    });

    if (!res.ok) return [];
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content || '';
    return content
      .split('\n')
      .map((line: string) => line.replace(/^\d+[.)]\s*/, '').trim())
      .filter((line: string) => line.length > 3 && line.length < 100)
      .slice(0, 3);
  } finally {
    done();
  }
}
