// ─────────────────────────────────────────────
// YouTube Transcript Background Synthesis
// ─────────────────────────────────────────────

import { findDocumentIds, getDocument, isPrimaryCapture, listProjects, updateDocumentContent, type StoredDocument } from '../../lib/db';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { buildFrontmatter, contentHasTag, parseFrontmatterFields, splitFrontmatter } from '../../lib/frontmatter';
import { addChunksToVectorStore, invalidateDocInVectorStore } from '../../lib/vector-store';
import { chatWithCustom } from '../llm-client';
import { handleSyncToDrive } from './drive-sync';

const synthesizingDocIds = new Set<string>();

const YOUTUBE_SYNTHESIS_SYSTEM_PROMPT =
  `You are an expert technical researcher and note-taker. ` +
  `Synthesize the following YouTube video transcript into a comprehensive, highly structured research document in Markdown.\n\n` +
  `Required Sections:\n` +
  `## Executive Summary\n` +
  `2-3 dense paragraphs summarizing the video's main thesis, key arguments, and primary conclusions.\n\n` +
  `## Key Topics & Deep Dives\n` +
  `Detailed sub-sections (###) covering specific concepts, tools mentioned (with pros/cons/pricing/costs if noted), workflows, processes, and technical details.\n\n` +
  `## Mistakes, Pitfalls & Costs\n` +
  `Specific mistakes, warnings, costs, traps, or negative experiences discussed in the video.\n\n` +
  `## Actionable Takeaways & Recommendations\n` +
  `Bullet points of concrete advice, best practices, and next steps for someone working in this domain.\n\n` +
  `RULES:\n` +
  `- Be dense with facts, names, tools, costs, and specific details mentioned in the video.\n` +
  `- Do NOT use vague generalities ("the speaker discusses various tools"). Name the exact tools and exact points!\n` +
  `- Write in clear Markdown with headings, bold terms, and structured lists.`;

export interface SynthesizeYouTubeParams {
  docId: string;
  linkTarget: string | null;
  title: string;
  author: string;
  url: string;
  rawMarkdown: string;
  skipDriveSync?: boolean;
}

export function buildSynthesizedMarkdown(params: SynthesizeYouTubeParams, synthesis: string): string {
  const { title, author, url, rawMarkdown } = params;
  const cleanRawBody = splitFrontmatter(rawMarkdown).body.trimStart();
  const now = new Date().toISOString();
  const updatedBody =
    `# ${title}\n\n` +
    (author ? `**Channel:** ${author}\n\n` : '') +
    `## Overview & Synthesized Notes\n\n` +
    synthesis.trim() +
    `\n\n---\n\n## Full Raw Transcript\n\n` +
    cleanRawBody;
  const newWordCount = updatedBody.split(/\s+/).filter(Boolean).length;

  return buildFrontmatter({
    title,
    type: 'youtube',
    source: url,
    author,
    captured: now,
    wordCount: newWordCount,
    extra: { synthesized: 1 }
  }) + updatedBody;
}

async function reindexSynthesizedDoc(
  docId: string,
  linkTarget: string | null,
  fullMarkdown: string
): Promise<number> {
  const newChunks = chunkDocument({ docShortId: makeDocShortId(docId), content: fullMarkdown });
  const savedChunks = await updateDocumentContent(docId, fullMarkdown, newChunks);

  if (linkTarget) {
    invalidateDocInVectorStore(linkTarget, docId);
    await addChunksToVectorStore(linkTarget, savedChunks);
  }
  invalidateDocInVectorStore('__library__', docId);
  await addChunksToVectorStore('__library__', savedChunks);
  return savedChunks.length;
}

/**
 * Synthesize a raw YouTube transcript into a rich, structured Markdown document
 * with executive summary, key tools/concepts, costs/mistakes, and actionable advice.
 * Updates IndexedDB content, re-chunks, re-embeds, and updates the vector store.
 */
export async function synthesizeYouTubeCapture(params: SynthesizeYouTubeParams): Promise<boolean> {
  const { docId, linkTarget, title, author, url, rawMarkdown } = params;
  if (synthesizingDocIds.has(docId)) return false;
  synthesizingDocIds.add(docId);
  try {
    console.log('[YOUTUBE SYNTHESIS] Starting background synthesis:', title, docId);
    const cleanRawBody = splitFrontmatter(rawMarkdown).body.trimStart();
    const transcriptForLlm = cleanRawBody.length > 60000
      ? cleanRawBody.slice(0, 60000) + '\n\n[... transcript truncated for synthesis ...]'
      : cleanRawBody;
    const userPrompt = `Title: ${title}\nChannel: ${author || 'Unknown'}\nURL: ${url}\n\n${transcriptForLlm}`;

    const synthesis = await chatWithCustom(YOUTUBE_SYNTHESIS_SYSTEM_PROMPT, [], userPrompt);
    if (!synthesis || synthesis.trim().length < 50) {
      console.warn('[YOUTUBE SYNTHESIS] Empty synthesis result, keeping raw capture:', docId);
      return false;
    }

    const fullMarkdown = buildSynthesizedMarkdown(params, synthesis);
    const chunkCount = await reindexSynthesizedDoc(docId, linkTarget, fullMarkdown);
    console.log('[YOUTUBE SYNTHESIS] Synthesized and re-indexed:', title, docId, 'chunks:', chunkCount);
    if (!params.skipDriveSync) handleSyncToDrive().catch(() => {});
    return true;
  } catch (e) {
    console.warn('[YOUTUBE SYNTHESIS] Background synthesis failed:', docId, e);
    return false;
  } finally {
    synthesizingDocIds.delete(docId);
  }
}

export function isYouTubeVideoUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be') {
    return parsed.pathname.length > 1;
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    return parsed.pathname === '/watch' || parsed.pathname.startsWith('/shorts/');
  }
  return false;
}

export function isUnsynthesizedYouTubeDoc(
  doc: Pick<StoredDocument, 'url' | 'title' | 'content' | 'isResearchSource'>
): boolean {
  if (!isPrimaryCapture(doc as StoredDocument)) return false;
  const content = doc.content || '';
  if (contentHasTag(content, 'research-source')) return false;

  const { yaml, body } = splitFrontmatter(content);
  if (body.includes('## Overview & Synthesized Notes')) return false;

  if (yaml) {
    const { fields } = parseFrontmatterFields(yaml);
    const isSynthesized = fields.some(([k, v]) => k === 'synthesized' && v !== '0' && v !== 'false');
    if (isSynthesized) return false;
    const docType = fields.find(([k]) => k === 'type')?.[1];
    return docType === 'youtube';
  }

  return isYouTubeVideoUrl(doc.url) && body.includes('## Transcript');
}

function extractYouTubeAuthor(content: string | undefined): string {
  const { yaml, body } = splitFrontmatter(content || '');
  if (yaml) {
    const fmAuthor = parseFrontmatterFields(yaml).fields.find(([k]) => k === 'author')?.[1];
    if (fmAuthor) return fmAuthor;
  }
  const match = /\*\*Channel:\*\*\s*(.+)/.exec(body);
  return match ? match[1].trim() : '';
}

/**
 * Scan for un-synthesized YouTube documents in IndexedDB and synthesize them in the background.
 */
export async function synthesizePendingYouTubeDocs(): Promise<number> {
  try {
    const pendingIds = await findDocumentIds(isUnsynthesizedYouTubeDoc);
    if (pendingIds.length === 0) return 0;

    console.log('[YOUTUBE SYNTHESIS] Found un-synthesized YouTube docs:', pendingIds.length);
    const projects = await listProjects().catch(() => []);

    let count = 0;
    for (const docId of pendingIds) {
      const doc = await getDocument(docId);
      if (!doc || !isUnsynthesizedYouTubeDoc(doc)) continue;
      const linkTarget = projects.find(p => p.documentIds?.includes(doc.id))?.id || null;
      const succeeded = await synthesizeYouTubeCapture({
        docId: doc.id,
        linkTarget,
        title: doc.title,
        author: extractYouTubeAuthor(doc.content),
        url: doc.url,
        rawMarkdown: doc.content,
        skipDriveSync: true,
      });
      if (succeeded) count++;
    }
    if (count > 0) handleSyncToDrive().catch(() => {});
    return count;
  } catch (e) {
    console.warn('[YOUTUBE SYNTHESIS] Error checking pending YouTube docs:', e);
    return 0;
  }
}
