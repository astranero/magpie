// ─────────────────────────────────────────────
// Chat Request /data Command Branch Helpers
// ─────────────────────────────────────────────

import { gatherWebSnippets } from '../deep-researcher';
import { isWebDataAgentEnabled } from './media-utils';
import { getObservedApiCalls, discoverPageEndpoints, agenticDataGather } from './agentic-data';
import {
  LANGUAGE_DIRECTIVE,
  type ChatBranch, type ChatTurn, type ChatRequestResult
} from './chat-prompts';

export interface DataCommandContext {
  rulesBlock: string;
  localeBlock: string;
  formattedHistory: ChatTurn[];
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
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
  ctx: DataCommandContext,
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

async function gatherDataWithFallback(
  q: string,
  signal: AbortSignal,
  onStatus?: (s: string) => void
): Promise<{ blocks: string[]; sources: Array<{ title: string; url: string }> }> {
  const { observed, discovered, host } = await collectActiveTabEndpoints();
  throwIfAborted(signal);
  const gathered = await agenticDataGather({ question: q, observed, discovered, host, signal, onStatus }).catch((e) => {
    if (signal.aborted) throw e;
    console.warn('[DATA] gather failed:', e);
    return { blocks: [] as string[], sources: [] as Array<{ title: string; url: string }> };
  });
  throwIfAborted(signal);
  if (gathered.blocks.length > 0) return gathered;

  onStatus?.('Searching target site APIs & web data…');
  const web = await gatherWebSnippets(buildDataSiteSearchQuery(q), { signal }).catch((e) => {
    if (signal.aborted) throw e;
    return null;
  });
  throwIfAborted(signal);
  if (web?.context) {
    return {
      blocks: [`\n\n--- WEB DATA & LISTINGS ---\n${web.context}\n--- END WEB DATA ---`],
      sources: web.sources || [],
    };
  }
  return gathered;
}

export async function handleDataCommandBranch(
  q: string,
  ctx: DataCommandContext,
  signal: AbortSignal,
  onStatus?: (s: string) => void
): Promise<ChatRequestResult> {
  if (!(await isWebDataAgentEnabled())) {
    return buildDataDisabledResult(ctx, onStatus);
  }
  try {
    const { blocks, sources } = await gatherDataWithFallback(q, signal, onStatus);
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
    if (signal.aborted) throw dataErr;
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
