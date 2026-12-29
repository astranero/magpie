// ─────────────────────────────────────────────
// Question intent resolution — heuristics (pure)
// ─────────────────────────────────────────────
// Decides when follow-up questions need rewriting, routes chat intents,
// extracts page/link keywords, and parses repository URLs & file trees.

import { countWords } from './quality-gate';

/** Pronouns and deictic phrases that only resolve against prior context. */
const DEICTIC_RE = /\b(it|its|this|that|these|those|them|they|he|she|him|her|the (page|skill|tool|repo|site|article|paper|library|project|one)|the above|previous|earlier)\b/i;

/** Elliptical openers that continue a prior turn rather than start fresh. */
const CONTINUATION_RE = /^(?:and|also|what about|how about|why not|then|so|but|ok(?:ay)?|now|next|more|again|i mean)\b/i;

/**
 * True when the question likely depends on conversation/page context and
 * should be rewritten before retrieval. Requires prior history.
 */
export function needsIntentResolution(prompt: string, historyLength: number): boolean {
  if (historyLength === 0) return false;
  const p = (prompt || '').trim();
  if (p.length === 0 || p.startsWith('/')) return false;
  if (CONTINUATION_RE.test(p) || DEICTIC_RE.test(p)) return true;
  return countWords(p) <= 3;
}

const CHITCHAT_RE = /^(hi+|hey+|hello+|yo|sup|hiya|howdy|heya|moi+|hei+|terve|moro|morning|good\s*(morning|afternoon|evening|day|night)|thank\s*you|thanks?|thx|ty|cheers|kiitos|kiitti|how\s*(are|r)\s*(you|u|ya)|how'?s\s*it\s*going|how\s*are\s*things|what'?s\s*up|wassup|whats\s*up|bye+|goodbye|see\s*ya|good\s*bye|ok(ay)?|k|cool|nice|great|awesome|sweet|perfect|lol|haha+|hah|hmm+|yay)[\s!.,?]*$/i;

/** True for short greetings/acknowledgements answered conversationally. */
export function isChitchat(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (p.length === 0 || p.length > 40 || p.startsWith('/')) return false;
  return CHITCHAT_RE.test(p);
}

/** True when a research topic genuinely calls for scholarly/academic literature. */
export function isAcademicQuery(topic: string): boolean {
  const strong = /\b(stud(?:y|ies)|research(?:ers?)?|evidence|clinical|trials?|meta-?analysis|peer[-\s]?reviewed|literature\s+review|systematic\s+review|efficacy|hypothesis|empirical|scientific|biolog\w*|chemistr\w*|physics|neuroscience|genetics?|genomics?|epidemiolog\w*|pharmacolog\w*|molecular|proteins?|disease|pathophysiolog\w*|cognition|neural|quantum|theorem|academ\w*|journal|preprints?|arxiv|doi\b|citations?)\b/i;
  const weak = /\b(mechanisms?|equations?|papers?|dataset)\b/i;
  const cosignal = /\b(research|stud(?:y|ies)|scientific|academ\w*|journal|clinical|theory|literature)\b/i;
  const t = topic || '';
  return strong.test(t) || (weak.test(t) && cosignal.test(t));
}

// ─────────────────────────────────────────────
// Page-context selection helpers (links / repo files)
// ─────────────────────────────────────────────

const LINK_STOPWORDS = new Set([
  'what', 'this', 'that', 'page', 'tell', 'about', 'how', 'much', 'many', 'does',
  'their', 'they', 'them', 'the', 'and', 'for', 'are', 'was', 'were', 'with',
  'from', 'into', 'your', 'you', 'have', 'has', 'can', 'could', 'would', 'should',
  'which', 'when', 'where', 'who', 'why', 'use', 'using', 'get', 'got', 'its',
  'more', 'info', 'information', 'give', 'show', 'explain', 'describe', 'current',
  'site', 'website', 'here', 'there', 'any', 'all', 'some', 'these', 'those',
  'work', 'works', 'like', 'want', 'need', 'find', 'look', 'inside', 'within',
]);

/** Content words from a question, for lexically matching link/file labels. */
export function questionKeywords(q: string): string[] {
  const words = (q || '').toLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) || [];
  return [...new Set(words)].filter(w =>
    (w.length >= 3 || /[぀-ヿ㐀-䶿一-鿿]/.test(w)) && !LINK_STOPWORDS.has(w));
}

/** True when a question keyword lands on a link's anchor text or its URL. */
export function lexicalLinkMatch(ref: { anchorText?: string; url: string }, keywords: string[]): boolean {
  const hay = `${ref.anchorText || ''} ${ref.url}`.toLowerCase();
  return keywords.some(k => hay.includes(k));
}

const NAV_SYNONYMS: string[][] = [
  ['pricing', 'price', 'prices', 'cost', 'costs', 'plan', 'plans', 'tier', 'tiers', 'subscription', 'subscriptions', 'billing', 'payment', 'quote', 'credits', 'credit'],
  ['docs', 'documentation', 'guide', 'guides', 'reference', 'manual', 'tutorial', 'tutorials'],
  ['api', 'apis', 'sdk', 'endpoint', 'endpoints', 'developer', 'developers', 'integration', 'integrations'],
  ['about', 'company', 'team', 'mission', 'story'],
  ['features', 'feature', 'capabilities', 'product', 'how-it-works'],
  ['contact', 'support', 'help', 'faq'],
  ['download', 'install', 'getting-started', 'get-started', 'signup', 'sign-up', 'register'],
];

/** Expand question keywords with navigational synonyms for LINK matching. */
export function expandNavKeywords(keywords: string[]): string[] {
  const out = new Set(keywords);
  for (const kw of keywords) {
    for (const group of NAV_SYNONYMS) {
      if (group.includes(kw)) for (const w of group) out.add(w);
    }
  }
  return [...out];
}

const IMPL_RE = /\b(how\s+(do(es)?|is|are|would|can)|what'?s?\s+behind|under\s+the\s+hood|behind\s+the\s+scenes?|mechanism|implement(s|ed|ation)?|architecture|back[- ]?end|server[- ]?side|source\s+code|code\s?base|internals?|works?\s+internally)\b/i;
export function isImplementationQuestion(q: string): boolean {
  return IMPL_RE.test(q || '');
}

const LOCATION_STRONG_RE = /\b(weather|wheather|weathre|weathe|wetther|weater|wether|forecast|climate|humidity|rain(?:ing|y)?|snow(?:ing|y)?|sunny|near\s?me|nearby|around\s+here|local(?:ly)?|closest|nearest|things\s+to\s+do|open\s+now|gas\s+prices?|my\s+area)\b/i;
const LOCATION_WEAK_RE = /\b(temperature|cold|hot|warm|chilly|freezing|restaurants?|cafes?|coffee|bars?|hotels?|traffic|directions)\b/i;
const LOCATION_COSIGNAL_RE = /\b(near|nearby|around\s+here|today|tomorrow|tonight|this\s+weekend|right\s+now|now\b|my\s+(?:area|city|town|neighbou?rhood)|outside)\b/i;

export function isLocationDependent(q: string): boolean {
  const s = q || '';
  if (LOCATION_STRONG_RE.test(s)) return true;
  return LOCATION_WEAK_RE.test(s) && LOCATION_COSIGNAL_RE.test(s);
}

const GENERAL_KNOWLEDGE_RE = /\b(weather|wheather|weathre|weathe|wetther|weater|wether|forecast|temperature|how\s+(hot|cold|warm)|is\s+it\s+(raining|snowing)|what\s+time\s+is\s+it|what\s+day\s+is|current\s+(time|date|day)|what('?s| is) today('?s| is) date|what\s+(is|are)\s+\d+\s*[\+\-\*\/]\s*\d+|calculate|celsius.*fahrenheit|fahrenheit.*celsius|convert\s+\d+|math\s+problem|who\s+(is|was|are|were)\s+(the|a)\s+(president|king|queen|prime\s+minister|ceo|leader)|capital\s+of|what\s+country\s+is|how\s+(tall|far|big|long|old)\s+is|population\s+of|what\s+is\s+the\s+(meaning|definition)\s+of|translate\s+("|'|\w)|how\s+(do|to)\s+(say|spell|pronounce)|rhyme|synonym|riddle|joke|fun\s+fact|did\s+you\s+know|trivia|who\s+(won|scored)|what\s+(team|player)|sports\s+score)\b/i;

export function isGeneralKnowledgeQuestion(q: string): boolean {
  const s = (q || '').trim();
  if (s.length > 120) return false;
  return isLocationDependent(s) || GENERAL_KNOWLEDGE_RE.test(s);
}

/** Best-effort place name from an IANA timezone: "Europe/Helsinki" → "Helsinki". */
export function timezoneToPlace(tz: string): string {
  if (!tz || !tz.includes('/')) return '';
  const city = tz.split('/').pop() || '';
  if (/^(UTC|GMT|Etc|Unknown)$/i.test(city)) return '';
  return city.replace(/_/g, ' ').trim();
}

const LANG_NAMES =
  '(?:languages?|kurdish|sorani|kurmanji|arabic|farsi|persian|turkish|finnish|swedish|norwegian|danish|icelandic|german|french|spanish|italian|portuguese|dutch|russian|ukrainian|polish|czech|slovak|greek|hebrew|hindi|urdu|bengali|tamil|telugu|punjabi|chinese|mandarin|cantonese|japanese|korean|vietnamese|thai|indonesian|malay|swahili|amharic|somali|english|estonian|latvian|lithuanian|hungarian|romanian|bulgarian|serbian|croatian|bosnian|albanian|azerbaijani|armenian|georgian|kazakh|uzbek|pashto|dari|tagalog|filipino|catalan|basque|galician|welsh|irish|gaelic)';
const ASSISTANT_META_RE = new RegExp(
  [
    `\\b(?:do|can|could|will|would|are)\\s+you\\b[^.?!]{0,40}\\b(?:speak|understand|translate|support|know|chat|talk|write|answer|reply|respond)\\b[^.?!]{0,30}\\b${LANG_NAMES}\\b`,
    `\\b(?:answer|reply|respond|write|chat|talk|speak|converse|communicate)\\b[^.?!]{0,20}\\bin\\s+${LANG_NAMES}\\b`,
    `\\byour?\\b[^.?!]{0,60}\\b(?:capab(?:le|ilit(?:y|ies))|abilit(?:y|ies)|limitations?)\\b[^.?!]{0,50}\\b(?:${LANG_NAMES}|chat?ting|speaking|talking|writing|answering)`,
    /^\s*(?:so\s+)?who\s+(?:are|r)\s+you\??\s*$/.source,
    /^\s*what\s+(?:can|do)\s+you\s+do\??\s*$/.source,
    /^\s*what\s+are\s+you\??\s*$/.source,
  ].join('|'),
  'iu',
);

export function isAssistantMetaQuestion(q: string): boolean {
  const s = (q || '').trim();
  if (!s || mentionsPageDeixis(s)) return false;
  return ASSISTANT_META_RE.test(s);
}

const PAGE_DEIXIS_RE = /\b(this|these|those)\s+(page|site|website|project|repo|repository|article|paper|docs?|documentation|company|product|tool|app|platform|framework|library|service|codebase|dataset)\b|\bthe\s+(page|site|website|repo|repository|article|documentation|codebase)\b|\bon\s+this\s+(page|site)\b/i;

export function mentionsPageDeixis(q: string): boolean {
  return PAGE_DEIXIS_RE.test(q || '');
}

const OVERLAP_STOP = new Set([
  'today', 'tomorrow', 'yesterday', 'tonight', 'now', 'new', 'old', 'good', 'bad',
  'thing', 'things', 'stuff', 'time', 'times', 'year', 'years', 'day', 'days',
  'week', 'weeks', 'month', 'lot', 'big', 'small', 'best', 'worst', 'top',
]);

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function hasWordBoundaryMatch(hay: string, needle: string): boolean {
  if (!needle) return false;
  let idx = hay.indexOf(needle);
  while (idx !== -1) {
    const prev = idx > 0 ? hay[idx - 1] : '';
    const next = idx + needle.length < hay.length ? hay[idx + needle.length] : '';
    if (!WORD_CHAR_RE.test(prev) && !WORD_CHAR_RE.test(next)) return true;
    idx = hay.indexOf(needle, idx + 1);
  }
  return false;
}

export function overlapsPage(q: string, pageText: string): boolean {
  const kw = questionKeywords(q).filter(k => !OVERLAP_STOP.has(k));
  if (!kw.length) return false;
  const hay = (pageText || '').toLowerCase();
  return kw.some(k => {
    if (/[぀-ヿ㐀-䶿一-鿿]/.test(k)) return hay.includes(k);
    return hasWordBoundaryMatch(hay, k);
  });
}

const ENUM_RE = /\b(list|enumerate|catalog)\b|\bwhat\s+(are|other|all)\b|\bwhich\s+\w+\s+(are|were)\b|\bwhat\s+\w+s\s+(are|were|is)\b|\bhow\s+many\b|\b(other|more|remaining|additional|rest\s+of)\s+\w+/i;
export function isEnumerationQuestion(q: string): boolean {
  return ENUM_RE.test(q || '');
}

const PAGE_META_RE = /\b(summar(y|ise|ize|ies)|tl;?dr|overview|gist|consensus|recap|takeaways?)\b|\bwhat('?s| is| does| are)\b[^?]*\b(this|the)\s+page\b/i;
export function isPageMetaQuestion(q: string): boolean {
  return PAGE_META_RE.test(q || '');
}

export function findRepoUrlInText(text: string, enterpriseHost?: string): string | null {
  const urls = (text || '').match(/https?:\/\/[^\s)"'<>\]]+/g) || [];
  for (const raw of urls) {
    const url = raw.replace(/[.,);]+$/, '');
    if (parseRepoUrl(url, enterpriseHost)) return url;
  }
  return null;
}

const STRUCTURE_RE = /\b(where\s+(is|are|do|does|can)|file\s*tree|directory|directories|folders?|structure|layout|organi[sz]ed|architecture|list\s+(the\s+)?(files?|dirs?|folders?|modules?)|what\s+files?|which\s+files?|repo\s+(structure|layout|contents?))\b/i;
export function isStructureQuestion(q: string): boolean {
  return STRUCTURE_RE.test(q || '');
}

export function isRefusalAnswer(text: string): boolean {
  const t = (text || '').toLowerCase().trim();
  if (t.length === 0 || t.length > 600) return false;
  if (t.includes('no_sources_in_workspace')) return true;
  return /\b(can(?:not|'t)|could\s?n(?:o|')t|unable to|do(?:n'?t| not)|does(?:n'?t| not))\b[^.]*\banswer\b/.test(t)
    || /\bnot\s+(found|available|present|included|mentioned|contained|specified|covered)\b[^.]*\b(source|document|workspace|material)/.test(t)
    || /\b(source|document|workspace|material)s?\b[^.]*\b(do(?:n'?t| not)|does(?:n'?t| not))\s+(contain|include|mention|cover|have|specify|provide|address|discuss)/.test(t)
    || /\bthis information was not found\b/.test(t)
    || /\bno (relevant )?(information|answer|match|data)\b[^.]*\b(source|document|workspace)/.test(t);
}

/** Compact history block for the rewrite prompt. */
export function formatHistoryForIntent(history: Array<{ role: string; content: string }>, maxTurns = 6, maxChars = 350): string {
  return history
    .slice(-maxTurns)
    .map(m => `${m.role}: ${m.content.slice(0, maxChars)}`)
    .join('\n');
}

// ─────────────────────────────────────────────
// Repository context (pure parts) — GitHub, GitLab, Azure DevOps, Bitbucket
// ─────────────────────────────────────────────

export type RepoProvider = 'github' | 'gitlab' | 'azure' | 'bitbucket';

export interface RepoRef {
  provider: RepoProvider;
  label: string;
  owner: string;
  repo: string;
  project?: string;
  branch?: string;
  enterpriseHost?: string;
}

const NON_REPO_GH_OWNERS = new Set(['topics', 'collections', 'features', 'marketplace', 'orgs', 'settings', 'notifications', 'sponsors']);

const REPO_SEGMENT_RE = /^[\w.-]+$/;

function parseGitHubRepoUrl(u: string, enterpriseHost?: string): RepoRef | null {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.host.replace(/^www\./, '');
  const allowedHosts = enterpriseHost && enterpriseHost !== 'github.com'
    ? ['github.com', enterpriseHost]
    : ['github.com'];
  if (!allowedHosts.includes(host)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0];
  const rawRepo = segments[1].replace(/\.git$/, '');
  if (!REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(rawRepo)) return null;
  if (NON_REPO_GH_OWNERS.has(owner)) return null;

  const branch = (segments[2] === 'tree' || segments[2] === 'blob') && segments[3]
    ? segments[3]
    : undefined;
  return {
    provider: 'github',
    label: `${owner}/${rawRepo}`,
    owner,
    repo: rawRepo,
    branch,
    ...(host !== 'github.com' ? { enterpriseHost: host } : {}),
  };
}

function parseGitLabRepoUrl(u: string): RepoRef | null {
  const m = u.match(/^https?:\/\/(?:www\.)?gitlab\.com\/([^?#]+)/);
  if (!m) return null;
  const [repoPart, actionPart] = m[1].split(/\/-\//, 2);
  const parts = repoPart.replace(/\.git$/, '').split('/').filter(Boolean);
  if (parts.length < 2 || !parts.every(p => /^[\w.-]+$/.test(p))) return null;
  const branchMatch = actionPart?.match(/^(?:tree|blob)\/([^/?#]+)/);
  return {
    provider: 'gitlab',
    label: parts.join('/'),
    owner: parts.slice(0, -1).join('/'),
    repo: parts[parts.length - 1],
    branch: branchMatch ? branchMatch[1] : undefined,
  };
}

function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseAzureRepoUrl(u: string): RepoRef | null {
  const m = u.match(/^https?:\/\/dev\.azure\.com\/([\w.-]+)\/([\w.%-]+)\/_git\/([\w.%-]+)/);
  if (!m) return null;
  const [, org, project, repo] = m;
  const branchMatch = u.match(/[?&]version=GB([^&#]+)/);
  const decodedProject = safeDecodeURIComponent(project);
  const decodedRepo = safeDecodeURIComponent(repo);
  return {
    provider: 'azure',
    label: `${org}/${decodedProject}/${decodedRepo}`,
    owner: org,
    project: decodedProject,
    repo: decodedRepo,
    branch: branchMatch ? safeDecodeURIComponent(branchMatch[1]) : undefined,
  };
}

function parseBitbucketRepoUrl(u: string): RepoRef | null {
  const m = u.match(/^https?:\/\/(?:www\.)?bitbucket\.org\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/src\/([^/?#]+))?(?:[/?#]|$)/);
  if (!m) return null;
  const [, owner, repo, branch] = m;
  return { provider: 'bitbucket', label: `${owner}/${repo}`, owner, repo, branch };
}

/** Extract a repository reference from a code-host page URL, else null. */
export function parseRepoUrl(url: string, enterpriseHost?: string): RepoRef | null {
  const u = url || '';
  return parseGitHubRepoUrl(u, enterpriseHost)
    ?? parseGitLabRepoUrl(u)
    ?? parseAzureRepoUrl(u)
    ?? parseBitbucketRepoUrl(u);
}

/** Choose which tree paths to inline for the model inside a character budget. */
export function selectTreePaths(paths: string[], question: string, budget = 12_000): { selected: string[]; truncated: boolean } {
  const total = paths.length;
  if (paths.join('\n').length <= budget) return { selected: paths, truncated: false };

  const keywords = (question || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}._-]+/u)
    .filter(w => w.length > 3);

  const matches = keywords.length > 0
    ? paths.filter(p => { const lp = p.toLowerCase(); return keywords.some(k => lp.includes(k)); })
    : [];

  const byDepth = [...paths].sort((a, b) =>
    (a.split('/').length - b.split('/').length) || a.localeCompare(b)
  );

  const selected: string[] = [];
  const seen = new Set<string>();
  let used = 0;
  const push = (p: string) => {
    if (seen.has(p) || used + p.length + 1 > budget) return;
    seen.add(p);
    selected.push(p);
    used += p.length + 1;
  };
  matches.forEach(push);
  byDepth.forEach(push);

  return { selected, truncated: selected.length < total };
}

const PROVIDER_NAMES: Record<RepoProvider, string> = {
  github: 'GitHub', gitlab: 'GitLab', azure: 'Azure DevOps', bitbucket: 'Bitbucket'
};

const BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|eot|pdf|zip|gz|tar|jar|wasm|onnx|bin|exe|dll|so|dylib|mp[34]|mov|avi|sqlite|db)$/i;

function scoreFileToken(lower: string, base: string, token: string): number {
  const tBase = token.split('/').pop()!;
  let score = 0;
  if (base === tBase) score += 10;
  if (token.includes('/') && lower.endsWith(token)) score += 8;
  else if (lower.includes(token) && token !== tBase) score += 2;
  return score;
}

function scoreIdentToken(stemNorm: string, token: string): number {
  const norm = token.replace(/[_-]/g, '');
  if (stemNorm === norm) return 6;
  if (stemNorm.includes(norm)) return 3;
  return 0;
}

function scoreTreePath(path: string, fileTokens: string[], identTokens: string[]): number {
  const lower = path.toLowerCase();
  const base = lower.split('/').pop()!;
  const stemNorm = base.replace(/\.\w{1,8}$/, '').replace(/[_-]/g, '');
  let score = 0;
  for (const t of fileTokens) score += scoreFileToken(lower, base, t);
  for (const t of identTokens) score += scoreIdentToken(stemNorm, t);
  return score;
}

/** Files in the tree the question is actually asking about. */
export function matchFilesInTree(paths: string[], question: string, max = 6): string[] {
  const filePaths = paths.filter(p => !p.endsWith('/') && !BINARY_EXT_RE.test(p));
  const fileTokens = (question.match(/[\w][\w./_-]*\.\w{1,8}/g) || []).map(t => t.toLowerCase());
  const identTokens = (question.match(/\b(?:[a-z]+[A-Z][A-Za-z]+|[a-z0-9]+(?:[_-][a-z0-9]+)+)\b/g) || [])
    .map(t => t.toLowerCase())
    .filter(t => t.length >= 5 && !fileTokens.some(f => f.includes(t)));
  if (fileTokens.length === 0 && identTokens.length === 0) return [];

  return filePaths
    .map(p => ({ p, score: scoreTreePath(p, fileTokens, identTokens), depth: p.split('/').length }))
    .filter(x => x.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.depth - b.depth) || a.p.localeCompare(b.p))
    .slice(0, max)
    .map(x => x.p);
}

/** Render the tree block injected into the system prompt. */
export function formatTreeBlock(ref: RepoRef, paths: string[], truncated: boolean): string {
  return (
    `\n\n--- REPOSITORY FILE TREE (${ref.label}, from the ${PROVIDER_NAMES[ref.provider]} API; NOT saved) ---\n` +
    paths.join('\n') +
    (truncated ? `\n[… tree truncated — paths matching the question are all included]` : '') +
    `\n--- END FILE TREE ---\n` +
    `Use this to answer questions about where files live in the repository. ` +
    `If a file is not in the tree, say it does not exist in the repo rather than guessing a location.`
  );
}

export type ChatIntent = 'workspace_docs' | 'open_page' | 'web_search' | 'general';

/** Classify a user question's intent for Auto mode routing. */
export function detectQueryIntent(
  prompt: string,
  opts: { hasPage?: boolean; hasWorkspaceDocs?: boolean } = {}
): ChatIntent {
  const p = (prompt || '').trim().toLowerCase();
  if (!p) return 'general';

  if (opts.hasPage && /\b(this page|current page|open page|summarize page|read page|page content|on this page)\b/i.test(p)) {
    return 'open_page';
  }
  if (/\b(my (docs|documents|papers|notes|workspace|sources|files|captures?|library)|in my project|saved (papers|articles|docs)|from my (sources|captures?|research)|according to (my|the) (sources|documents|papers))\b/i.test(p)) {
    return opts.hasWorkspaceDocs ? 'workspace_docs' : 'general';
  }
  if (/\b(create a report|write a report|make a report|generate a report|find out everything|comprehensive (list|overview|guide|summary|analysis|report)|summarize (all|everything|what))\b/i.test(p)) {
    return opts.hasWorkspaceDocs ? 'workspace_docs' : 'web_search';
  }
  if (/\b(search the web|search online|live web|latest news|current (market|price|weather|events|status)|recent updates?|right now|as of today)\b/i.test(p)) {
    return 'web_search';
  }
  return 'general';
}

/** Strips meta preambles and conversational directives for cleaner retrieval queries. */
export function stripConversationalPreamble(query: string): string {
  if (!query) return '';
  let cleaned = query.trim();

  cleaned = cleaned.replace(/^(according to (my|the) (sources|documents|papers|library|workspace|captures?)|based on (my|the) (sources|documents|papers)|from my (sources|captures?|notes)|in my (sources|documents|workspace)|can you (please )?|please )[\s,:]*/i, '');
  cleaned = cleaned.replace(/^(create|write|make|generate) a (report|summary|overview|analysis) (on|about|of|regarding)\s*/i, '');
  cleaned = cleaned.replace(/^summarize (all|everything|what|the)\s*/i, '');
  cleaned = cleaned.replace(/^find out (everything|all) (about|on)\s*/i, '');
  cleaned = cleaned.replace(/\s*[\.,]*\s*find out (everything|all).*$/i, '');

  cleaned = cleaned.trim();
  return cleaned.length > 3 ? cleaned : query;
}
