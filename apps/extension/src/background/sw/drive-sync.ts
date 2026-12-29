// ─────────────────────────────────────────────
// Google Drive — Optional Sync, Import, and Reconcile
// ─────────────────────────────────────────────

import {
  saveDocument, updateDocumentSync, getUnsyncedDocuments,
  linkDocumentToProject, getProject, listProjects, createProject,
  getKnownDriveFileIds, resetSyncStatus, getSyncStats
} from '../../lib/db';
import { assertSafeDriveFolderCreation } from '../../lib/drive-guard';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { PROJECT_FOLDERS, folderForDocument, frontmatterType } from '../../lib/vault-layout';
import { addChunksToVectorStore } from '../../lib/vector-store';

export interface DriveFileEntry {
  id: string;
  name: string;
  mimeType: string;
  createdTime: string;
  parents?: string[];
}

interface DriveMarkdownSummary {
  id: string;
  name: string;
  createdTime: string;
  alreadyImported?: boolean;
}

const reportSyncProgress = (text: string): void => {
  chrome.runtime.sendMessage({ action: 'SYNC_PROGRESS', text }).catch(() => {});
};

export function getToken(interactive: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!chrome.identity?.getAuthToken) {
      reject(new Error('Google sign-in is not available. Grant the optional identity permission.'));
      return;
    }
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError?.message || 'Not authenticated'));
      } else {
        resolve(token);
      }
    });
  });
}

export async function clearToken(): Promise<void> {
  try {
    const token = await getToken(false);
    await new Promise<void>((resolve) => {
      chrome.identity.removeCachedAuthToken({ token }, () => resolve());
    });
    await fetch(`https://accounts.google.com/o/oauth2/revoke?token=${token}`).catch(() => {});
  } catch {
    // No token cached
  }
}

async function driveRequest(path: string, token: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? AbortSignal.timeout(45_000);
  let res: Response;
  try {
    res = await fetch(`https://www.googleapis.com${path}`, {
      ...init,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.headers ?? {})
      }
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error('Drive request timed out — check your connection and try again.');
    }
    throw e;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Drive API ${res.status}: ${res.statusText}. ${body}`);
  }
  return res;
}

async function verifyCachedFolder(token: string, folderId: string): Promise<string | null> {
  try {
    const checkRes = await driveRequest(`/drive/v3/files/${folderId}?fields=id,trashed`, token);
    const checkData = await checkRes.json();
    return checkData.trashed ? null : folderId;
  } catch {
    return null;
  }
}

async function ensureFolder(token: string): Promise<string> {
  const storage = await chrome.storage.local.get(['driveFolderName', 'driveFolderId']);
  const folderName = storage.driveFolderName || 'Magpie';

  if (storage.driveFolderId) {
    const valid = await verifyCachedFolder(token, storage.driveFolderId);
    if (valid) return valid;
  }

  const q = encodeURIComponent(
    `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await driveRequest(`/drive/v3/files?q=${q}&fields=files(id)`, token);
  const searchData = await searchRes.json();
  if (searchData.files?.length > 0) {
    const id = searchData.files[0].id;
    await chrome.storage.local.set({ driveFolderId: id });
    return id;
  }

  // Wrong-folder guard: never silently create a brand-new empty Drive folder
  // when local documents already reference previously synced Drive files.
  const knownDriveIds = await getKnownDriveFileIds();
  assertSafeDriveFolderCreation(folderName, knownDriveIds.size);

  const createRes = await driveRequest('/drive/v3/files', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' })
  });
  const createData = await createRes.json();
  await chrome.storage.local.set({ driveFolderId: createData.id });
  return createData.id;
}

/**
 * Ensure a subfolder exists inside a parent folder.
 */
async function ensureSubfolder(token: string, parentId: string, name: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${name}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`
  );
  const searchRes = await driveRequest(`/drive/v3/files?q=${q}&fields=files(id)`, token);
  const searchData = await searchRes.json();
  if (searchData.files?.length > 0) return searchData.files[0].id;

  const createRes = await driveRequest('/drive/v3/files', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] })
  });
  const createData = await createRes.json();
  return createData.id;
}

/** Keep one path segment (folder or filename stem) safe across OSes and Drive. */
function sanitizeSegment(name: string): string {
  return (name || '')
    .replace(/[/\\?%*:|"<>]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .substring(0, 120)
    .trim() || 'untitled';
}

async function uploadMarkdown(
  token: string,
  folderId: string,
  fileName: string,
  content: string,
  existingFileId?: string
): Promise<string> {
  const boundary = '----MAGPIE_BOUNDARY';
  const metadata: Record<string, unknown> = existingFileId
    ? { name: fileName, mimeType: 'text/markdown' }
    : { name: fileName, mimeType: 'text/markdown', parents: [folderId] };

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(metadata) +
    `\r\n--${boundary}\r\n` +
    `Content-Type: text/markdown; charset=UTF-8\r\n\r\n` +
    content +
    `\r\n--${boundary}--`;

  const path = existingFileId
    ? `/upload/drive/v3/files/${existingFileId}?uploadType=multipart`
    : '/upload/drive/v3/files?uploadType=multipart';

  const res = await driveRequest(path, token, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  const data = await res.json();
  return data.id;
}

async function getOrCreateCachedSubfolder(
  token: string,
  parentId: string,
  name: string,
  cacheKey: string,
  cache: Map<string, string>
): Promise<string> {
  const existing = cache.get(cacheKey);
  if (existing) return existing;
  const created = await ensureSubfolder(token, parentId, name);
  cache.set(cacheKey, created);
  return created;
}

async function resolveDocTargetFolder(
  token: string,
  magpieFolderId: string,
  doc: any,
  projectMap: Map<string, string>,
  subfolderCache: Map<string, string>
): Promise<string> {
  if (!doc.projectId) return magpieFolderId;
  const projectName = projectMap.get(doc.projectId);
  if (!projectName) return magpieFolderId;

  const projectSubId = await getOrCreateCachedSubfolder(
    token, magpieFolderId, sanitizeSegment(projectName), doc.projectId, subfolderCache
  );
  const leaf = folderForDocument({
    url: doc.url,
    title: doc.title,
    isResearchSource: doc.isResearchSource,
    frontmatterType: frontmatterType(doc.content || ''),
  });
  return getOrCreateCachedSubfolder(
    token, projectSubId, leaf, `${doc.projectId}/${leaf}`, subfolderCache
  );
}

async function uploadDocWithFallback(
  token: string,
  targetFolderId: string,
  fileName: string,
  doc: { content: string; driveFileId?: string }
): Promise<string> {
  try {
    return await uploadMarkdown(token, targetFolderId, fileName, doc.content, doc.driveFileId);
  } catch (err) {
    if (!doc.driveFileId) throw err;
    return uploadMarkdown(token, targetFolderId, fileName, doc.content);
  }
}

export async function handleSyncToDrive(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const interactive = !!(request?.interactive);
  const token = await getToken(interactive);
  const magpieFolderId = await ensureFolder(token);
  const unsynced = await getUnsyncedDocuments();

  const projects = await listProjects();
  const projectMap = new Map(projects.map(p => [p.id, p.title]));
  const subfolderCache = new Map<string, string>();

  let synced = 0;
  const errors: string[] = [];
  reportSyncProgress(unsynced.length ? `Uploading 0/${unsynced.length} to Drive…` : 'Checking Drive…');

  for (const doc of unsynced) {
    try {
      const fileName = doc.title.replace(/[/\\?%*:|"<>]+/g, '-').substring(0, 120) + '.md';
      const targetFolderId = await resolveDocTargetFolder(token, magpieFolderId, doc, projectMap, subfolderCache);
      const driveFileId = await uploadDocWithFallback(token, targetFolderId, fileName, doc);
      await updateDocumentSync(doc.id, true, driveFileId);
      reportSyncProgress(`Uploading ${synced + 1}/${unsynced.length} to Drive…`);
      synced++;
    } catch (err) {
      errors.push(`${doc.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (synced > 0) {
    await chrome.storage.local.set({ lastDriveSyncAt: new Date().toISOString() });
  }
  return { synced, total: unsynced.length, errors };
}

async function fetchDriveFolderPage(
  token: string,
  encodedQuery: string,
  pageToken?: string
): Promise<{ files: DriveFileEntry[]; nextPageToken?: string }> {
  const params =
    `q=${encodedQuery}&fields=nextPageToken,files(id,name,mimeType,createdTime,parents)` +
    `&orderBy=createdTime desc&pageSize=1000` +
    (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
  const res = await driveRequest(`/drive/v3/files?${params}`, token);
  const data = await res.json();
  return { files: data.files || [], nextPageToken: data.nextPageToken || undefined };
}

function classifyFolderEntries(
  files: DriveFileEntry[],
  out: DriveFileEntry[],
  toScan: string[],
  onFolder?: (f: { id: string; name: string }) => boolean
): void {
  for (const f of files) {
    if (f.mimeType === 'application/vnd.google-apps.folder') {
      if (!onFolder || onFolder(f)) toScan.push(f.id);
    } else {
      out.push(f);
    }
  }
}

/**
 * Every non-folder file under `rootFolderId`, following subfolders AND pages.
 */
async function listDriveTree(
  token: string,
  rootFolderId: string,
  onFolder?: (f: { id: string; name: string }) => boolean,
): Promise<DriveFileEntry[]> {
  const out: DriveFileEntry[] = [];
  const toScan = [rootFolderId];
  const seen = new Set<string>();

  while (toScan.length > 0) {
    const parentId = toScan.pop()!;
    if (seen.has(parentId)) continue;
    seen.add(parentId);

    const encodedQuery = encodeURIComponent(`'${parentId}' in parents and trashed=false`);
    let pageToken: string | undefined;
    do {
      const page = await fetchDriveFolderPage(token, encodedQuery, pageToken);
      classifyFolderEntries(page.files, out, toScan, onFolder);
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  return out;
}

async function findProjectSubfolderId(token: string, rootId: string, projectId: string): Promise<string | null> {
  const project = await getProject(projectId).catch(() => null);
  const name = project?.title;
  if (!name || name === 'Default Session') return null;
  const q = encodeURIComponent(
    `name='${sanitizeSegment(name)}' and mimeType='application/vnd.google-apps.folder' and '${rootId}' in parents and trashed=false`
  );
  const res = await driveRequest(`/drive/v3/files?q=${q}&fields=files(id)`, token);
  const data = await res.json();
  return data.files?.[0]?.id ?? null;
}

async function listProjectMarkdown(
  token: string,
  rootId: string,
  subfolderId: string | null,
): Promise<DriveMarkdownSummary[]> {
  const scanId = subfolderId ?? rootId;
  const tree = await listDriveTree(token, scanId, () => false);
  return tree
    .filter(f => f.name?.endsWith('.md'))
    .map(f => ({ id: f.id, name: f.name, createdTime: f.createdTime }));
}

async function downloadAndSaveDriveMarkdown(
  token: string,
  projectId: string,
  file: { id: string; name: string; createdTime?: string }
): Promise<void> {
  const contentRes = await driveRequest(`/drive/v3/files/${file.id}?alt=media`, token);
  const content = await contentRes.text();
  const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
  const chunks = chunkDocument({ docShortId, content });

  const { id: docId, chunks: savedChunks } = await saveDocument({
    title: file.name?.replace(/\.md$/i, '') || 'Imported',
    url: '',
    content,
    capturedAt: file.createdTime || new Date().toISOString(),
    wordCount: content.split(/\s+/).length,
    syncedToDrive: true,
    driveFileId: file.id,
  }, chunks);

  await linkDocumentToProject(projectId, docId);
  await addChunksToVectorStore(projectId, savedChunks);
}

async function runBoundedQueue<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < items.length) {
      await task(items[idx++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

export async function handleImportFromDrive(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = await getToken(false);
  const rootFolderId = await ensureFolder(token);
  const projectId = request.projectId as string;
  if (!projectId) throw new Error('projectId is required for importing');

  const wanted = Array.isArray(request.fileIds) ? new Set(request.fileIds as string[]) : null;
  const subfolderId = await findProjectSubfolderId(token, rootFolderId, projectId);
  let allFiles = await listProjectMarkdown(token, rootFolderId, subfolderId);
  if (wanted) allFiles = allFiles.filter(f => wanted.has(f.id));

  const known = await getKnownDriveFileIds();
  const skipped = allFiles.filter(f => known.has(f.id)).length;
  allFiles = allFiles.filter(f => !known.has(f.id));

  let imported = 0;
  reportSyncProgress(allFiles.length ? `Importing 0/${allFiles.length} from Drive…` : 'Nothing new to import.');

  await runBoundedQueue(allFiles, 3, async (file) => {
    try {
      await downloadAndSaveDriveMarkdown(token, projectId, file);
      imported++;
      reportSyncProgress(`Importing ${imported}/${allFiles.length} from Drive…`);
    } catch {
      // Skip files that fail to import
    }
  });

  return { imported, total: allFiles.length, skipped };
}

async function listRootSubfolders(token: string, rootId: string): Promise<Array<{ id: string; name: string }>> {
  const fq = encodeURIComponent(
    `'${rootId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const foldersRes = await driveRequest(`/drive/v3/files?q=${fq}&fields=files(id,name)&pageSize=1000`, token);
  return (await foldersRes.json()).files || [];
}

async function listUnimportedSubfolderFiles(
  token: string,
  folderId: string,
  known: Set<string>
): Promise<Array<{ id: string; name: string; createdTime?: string }>> {
  const mq = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
  const filesRes = await driveRequest(
    `/drive/v3/files?q=${mq}&fields=files(id,name,createdTime)&pageSize=1000`, token,
  );
  const files = (await filesRes.json()).files || [];
  return files.filter((f: any) => f.name?.endsWith('.md') && !known.has(f.id));
}

async function reconcileOneSubfolder(
  token: string,
  folder: { id: string; name: string },
  state: { byTitle: Map<string, string>; known: Set<string>; imported: number; projectsCreated: number; errors: string[] }
): Promise<void> {
  let projectId = state.byTitle.get(folder.name.toLowerCase());
  if (!projectId) {
    projectId = await createProject(folder.name);
    state.byTitle.set(folder.name.toLowerCase(), projectId);
    state.projectsCreated++;
  }

  const mdFiles = await listUnimportedSubfolderFiles(token, folder.id, state.known);
  for (const file of mdFiles) {
    try {
      await downloadAndSaveDriveMarkdown(token, projectId, file);
      state.known.add(file.id);
      state.imported++;
      reportSyncProgress(`Restoring ${state.imported} from Drive…`);
    } catch (err) {
      state.errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Two-way reconcile: pull EVERY project back from Drive.
 */
export async function handleReconcileFromDrive(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = await getToken(!!(request?.interactive));
  const rootId = await ensureFolder(token);
  reportSyncProgress('Scanning Drive…');

  const subfolders = await listRootSubfolders(token, rootId);
  const projects = await listProjects();
  const state = {
    byTitle: new Map(projects.map(p => [p.title.toLowerCase(), p.id])),
    known: await getKnownDriveFileIds(),
    imported: 0,
    projectsCreated: 0,
    errors: [] as string[],
  };

  for (const folder of subfolders) {
    await reconcileOneSubfolder(token, folder, state);
  }

  reportSyncProgress(state.imported ? `Restored ${state.imported} document(s) from Drive.` : 'Everything already in sync.');
  return {
    imported: state.imported,
    projectsCreated: state.projectsCreated,
    folders: subfolders.length,
    errors: state.errors
  };
}

/**
 * Create the Drive subfolder for a project up front.
 */
export async function handleEnsureProjectSubfolder(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = typeof request?.projectId === 'string' ? request.projectId : '';
  if (!projectId) return { ok: false };
  try {
    const project = await getProject(projectId);
    if (!project?.title) return { ok: false };
    const token = await getToken(false);
    const rootId = await ensureFolder(token);
    const subId = await ensureSubfolder(token, rootId, sanitizeSegment(project.title));
    for (const name of PROJECT_FOLDERS) {
      await ensureSubfolder(token, subId, name).catch(() => {});
    }
    return { ok: true, subId };
  } catch {
    return { ok: false };
  }
}

export async function handleListDriveFiles(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = await getToken(false);
  const rootId = await ensureFolder(token);
  const projectId = typeof request?.projectId === 'string' ? request.projectId : undefined;

  let files: Array<{ id: string; name: string; createdTime: string }>;
  if (projectId) {
    const subfolderId = await findProjectSubfolderId(token, rootId, projectId);
    files = await listProjectMarkdown(token, rootId, subfolderId);
  } else {
    files = (await listDriveTree(token, rootId, f => !!f.name && !f.name.startsWith('.')))
      .filter(f => f.name?.endsWith('.md'))
      .map(f => ({ id: f.id, name: f.name, createdTime: f.createdTime }));
  }

  const known = await getKnownDriveFileIds();
  return { files: files.map(f => ({ ...f, alreadyImported: known.has(f.id) })) };
}

export async function handleResetSyncStatus(): Promise<Record<string, unknown>> {
  const resetCount = await resetSyncStatus();
  return { resetCount };
}

export async function handleSyncStatus(): Promise<Record<string, unknown>> {
  const stats = await getSyncStats();
  const s = await chrome.storage.local.get(['lastDriveSyncAt']);
  return { ...stats, lastSyncAt: (s.lastDriveSyncAt as string) || null };
}
