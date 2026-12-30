// ─────────────────────────────────────────────
// Chat Transcript Export & Save-Answer-as-Note Helpers
// ─────────────────────────────────────────────

import { stripCitationsForCopy } from './citations';
import { buildFrontmatter } from './frontmatter';

export interface ExportableChatTurn {
  role: 'user' | 'assistant' | 'system' | string;
  text: string;
  provider?: string;
}

export interface SavedNoteOptions {
  model?: string;
  savedAtIso?: string;
}

export interface SavedNotePayload {
  title: string;
  fileName: string;
  content: string;
}

const SLASH_CMD_PREFIX_RE = /^\/[a-z0-9-]+\s+/i;
const HEADING_RE = /^#{1,3}\s+(.+)$/m;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g;
const UNSAFE_FILE_CHARS_RE = /[/\\?%*:|"<>]/g;

function cleanTitleCandidate(raw: string): string {
  const collapsed = raw
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.?!:;]+$/, '');
  if (!collapsed) return '';
  const capitalized = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
  return capitalized.slice(0, 72).trim();
}

function deriveNoteTitle(cleanBody: string, promptText?: string): string {
  const headingMatch = cleanBody.match(HEADING_RE);
  if (headingMatch?.[1]) {
    const h = cleanTitleCandidate(headingMatch[1]);
    if (h.length >= 4) return h;
  }
  const strippedPrompt = (promptText || '').trim().replace(SLASH_CMD_PREFIX_RE, '');
  const p = cleanTitleCandidate(strippedPrompt);
  if (p.length >= 4) return p;

  const firstLine = cleanBody.split('\n').find((l) => l.trim().length > 0) || '';
  const fallback = cleanTitleCandidate(firstLine.replace(/^[-*>\d.#]+\s*/, ''));
  return fallback || 'Vesper Note';
}

function toSafeFileName(title: string): string {
  const safe = title
    .replace(UNSAFE_FILE_CHARS_RE, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();
  return `${safe || 'vesper-note'}.md`;
}

/** Build a cleanly titled Markdown note with YAML frontmatter from an assistant reply. */
export function buildSavedNoteMarkdown(
  answerText: string,
  promptText?: string,
  opts: SavedNoteOptions = {}
): SavedNotePayload {
  const cleanBody = stripCitationsForCopy(answerText || '').trim();
  const title = deriveNoteTitle(cleanBody, promptText);
  const savedAt = opts.savedAtIso || new Date().toISOString();
  const promptSection = promptText?.trim()
    ? `## Question\n\n> ${promptText.trim().replace(/\n/g, '\n> ')}\n\n`
    : '';
  const body = `${promptSection}${cleanBody}\n`;
  const wordCount = body.split(/\s+/).filter(Boolean).length;

  const frontmatter = buildFrontmatter({
    title,
    type: 'note',
    source: opts.model ? `vesper-chat (${opts.model})` : 'vesper-chat',
    captured: savedAt,
    wordCount,
    tags: ['vesper-note'],
  });

  return {
    title,
    fileName: toSafeFileName(title),
    content: `${frontmatter}${body}`,
  };
}

function formatTranscriptTurn(turn: ExportableChatTurn): string {
  const body = stripCitationsForCopy(turn.text || '').trim();
  if (!body) return '';
  if (turn.role === 'user') return `## You\n\n${body}`;
  if (turn.role === 'system') return `> ${body.replace(/\n/g, '\n> ')}`;
  const modelTag = turn.provider && turn.provider !== 'custom' ? ` · \`${turn.provider}\`` : '';
  return `## Vesper${modelTag}\n\n${body}`;
}

/** True when at least one chat turn contains non-empty text to export. */
export function hasExportableChatContent(messages: ExportableChatTurn[]): boolean {
  return messages.some((m) => stripCitationsForCopy(m.text || '').trim().length > 0);
}

/** Format a workspace chat thread as a clean, Obsidian-ready Markdown transcript. */
export function formatChatTranscriptMarkdown(
  workspaceTitle: string,
  messages: ExportableChatTurn[],
  exportedAtIso = new Date().toISOString()
): string {
  const title = workspaceTitle.trim()
    ? `${workspaceTitle.trim()} — Chat Export`
    : 'Vesper Chat Export';
  const turns = messages.map(formatTranscriptTurn).filter(Boolean);

  return [
    `# ${title}`,
    '',
    `_Exported from Vesper on ${exportedAtIso.slice(0, 10)}_`,
    '',
    '---',
    '',
    turns.join('\n\n---\n\n'),
    '',
  ].join('\n');
}
