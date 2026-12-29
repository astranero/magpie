import { saveDocument, linkDocumentToProject, listDocuments } from '../../lib/db';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { buildFrontmatter } from '../../lib/frontmatter';
import { addChunksToVectorStore } from '../../lib/vector-store';
import { semaphore } from '../../lib/semaphore';
import { assembleReportBody, buildSourcesDocMarkdown, dedupeSourceRecords } from './sources';
import type { AgentLabel, SourceRecord } from './types';

// F9: serial indexing — one document at a time through the ONNX embedding
// pipeline so peak WASM memory stays ~constant regardless of session size.
const indexingSem = semaphore(1);

/** Titles for `[Source: …]` headers so the model never cites bare UUIDs. */
export async function docTitleMap(projectId: string): Promise<Map<string, string>> {
  try {
    const docs = await listDocuments(projectId);
    return new Map(docs.map(d => [d.id, d.title]));
  } catch {
    return new Map();
  }
}

/**
 * Save a scraped research source as a first-class library document, link it
 * to the active project, and embed its chunks serially.
 */
export async function indexResearchDoc(
  projectId: string,
  title: string,
  url: string,
  markdown: string,
  label: AgentLabel,
  bibtex?: string
): Promise<string> {
  const docType = label === 'ACADEMIC' ? 'academic' as const : 'web-capture' as const;
  const wordCount = markdown.split(/\s+/).filter(Boolean).length;
  const fullMarkdown = buildFrontmatter({
    title: title || 'Untitled',
    type: docType,
    source: url || undefined,
    wordCount,
    tags: ['research-source', label.toLowerCase()],
  }) + markdown;

  const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
  const rawChunks = chunkDocument({ docShortId, content: fullMarkdown });

  const { id: docId, chunks: savedChunks, isDuplicate } = await indexingSem(() => saveDocument({
    title: title || 'Untitled',
    url: url || '',
    content: fullMarkdown,
    capturedAt: new Date().toISOString(),
    favicon: '',
    wordCount,
    syncedToDrive: false,
    enabled: true,
    bibtex,
    isResearchSource: true,
  }, rawChunks));

  await linkDocumentToProject(projectId, docId);
  if (!isDuplicate) {
    await addChunksToVectorStore(projectId, savedChunks);
  }
  return docId;
}

/**
 * Persist the consolidated source list as a browsable project document
 * (`enabled: false`, zero chunks so it never enters retrieval).
 */
export async function saveResearchSourcesDoc(
  projectId: string,
  topic: string,
  records: SourceRecord[]
): Promise<void> {
  const unique = dedupeSourceRecords(records).filter(r => r.url);
  if (unique.length === 0) return;

  const truncatedTopic = topic.length > 100 ? topic.slice(0, 97) + '…' : topic;
  const body = buildSourcesDocMarkdown(topic, records);
  const wordCount = body.split(/\s+/).filter(Boolean).length;
  const content = buildFrontmatter({
    title: `Research Sources — ${truncatedTopic}`,
    type: 'research-sources',
    wordCount,
    tags: ['research-sources'],
  }) + body;

  const { id } = await saveDocument({
    title: `Research Sources — ${truncatedTopic}`,
    url: '',
    content,
    capturedAt: new Date().toISOString(),
    favicon: '',
    wordCount,
    syncedToDrive: false,
    enabled: false,
  }, []);
  await linkDocumentToProject(projectId, id);
}

/** Persist the assembled synthesis report and its companion Research Sources doc. */
export async function saveSynthesisReport(
  projectId: string,
  topic: string,
  synthesis: string,
  sources: SourceRecord[],
  mode: 'quick' | 'deep'
): Promise<void> {
  const truncatedTopic = topic.length > 120 ? topic.slice(0, 117) + '…' : topic;
  const title = `Deep Research: ${truncatedTopic}`;
  const { body } = assembleReportBody(synthesis, topic, sources);
  const fullSynthesisMarkdown = buildFrontmatter({
    title,
    type: 'deep-research',
    source: mode === 'deep' ? 'multi-agent-researcher' : 'deep-research-agent',
    wordCount: body.split(/\s+/).filter(Boolean).length,
    tags: [mode === 'deep' ? 'multi-agent' : 'quick-research'],
  }) + body;

  const tempId = crypto.randomUUID?.() ?? `${Date.now()}`;
  const docShortId = makeDocShortId(tempId);
  const synthChunks = chunkDocument({ docShortId, content: fullSynthesisMarkdown });

  const { id: docId, chunks: savedChunks } = await saveDocument({
    title,
    url: '',
    content: fullSynthesisMarkdown,
    capturedAt: new Date().toISOString(),
    favicon: '',
    wordCount: fullSynthesisMarkdown.split(/\s+/).length,
    syncedToDrive: false,
  }, synthChunks);

  await linkDocumentToProject(projectId, docId);
  await addChunksToVectorStore(projectId, savedChunks);

  await saveResearchSourcesDoc(projectId, topic, sources).catch(err =>
    console.warn('Failed to save research sources doc:', err)
  );
}
