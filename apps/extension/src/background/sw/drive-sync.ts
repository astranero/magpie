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
import {
  type DriveAuthSession,
  type SyncRunOptions,
  sanitizeSegment,
  isVisibleDriveFolder,
  isMarkdownFileName,
  buildDriveFolderSearchQuery,
  buildDriveChildrenQuery,
  buildDriveDirectFilesQuery,
  createDriveOperationQueue,
} from './drive-sync-helpers';
import {
  type DriveFileEntry,
  getToken,
  clearToken,
  createAuthSession,
  driveRequest,
  findFolderByQuery,
  fetchAllDriveQueryFiles,
  listDriveTree,
  uploadMarkdown,
  runBoundedQueue,
} from './drive-sync-client';

export { type DriveFileEntry, getToken, clearToken };

interface DriveMarkdownSummary {
  id: string;
  name: string;
  createdTime: string;
  alreadyImported?: boolean;
}

interface ReconcileState {
  byTitle: Map<string, string>;
  known: Set<string>;
  imported: number;
  projectsCreated: number;
  errors: string[];
}

const driveQueue = createDriveOperationQueue();

const reportSyncProgress = (text: string): void => {
  chrome.runtime.sendMessage({ action: 'SYNC_PROGRESS', text }).catch(() => {});
};

async function verifyCachedFolder(
  auth: DriveAuthSession,
  folderId: string,
  expectedName: string
): Promise<string | null> {
  try {
    const checkRes = await driveRequest(`/drive/v3/files/${folderId}?fields=id,name,trashed`, auth);
    const checkData = await checkRes.json();
    if (checkData.trashed || checkData.name !== expectedName) return null;
    return folderId;
  } catch (err) {
    if (err instanceof Error && /Drive API 401|Not authenticated/i.test(err.message)) throw err;
    return null;
  }
}

async function ensureFolder(auth: DriveAuthSession, allowCreateDuplicate = false): Promise<string> {
  const storage = await chrome.storage.local.get(['driveFolderName', 'driveFolderId']);
  const folderName = (storage.driveFolderName as string) || 'Magpie';

  if (storage.driveFolderId) {
    const valid = await verifyCachedFolder(auth, storage.driveFolderId as string, folderName);
    if (valid) return valid;
  }

  const existingId =
    (await findFolderByQuery(auth, buildDriveFolderSearchQuery(folderName, 'root')))
    ?? (await findFolderByQuery(auth, buildDriveFolderSearchQuery(folderName)));
  if (existingId) {
    await chrome.storage.local.set({ driveFolderId: existingId });
    return existingId;
  }

  // Wrong-folder guard: never silently create a brand-new empty Drive folder
  // when local documents already reference previously synced Drive files.
  const knownDriveIds = await getKnownDriveFileIds();
  assertSafeDriveFolderCreation(folderName, knownDriveIds.size, allowCreateDuplicate);

  const createRes = await driveRequest('/drive/v3/files', auth, {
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
async function ensureSubfolder(auth: DriveAuthSession, parentId: string, name: string): Promise<string> {
  const existing = await findFolderByQuery(auth, buildDriveFolderSearchQuery(name, parentId));
  if (existing) return existing;

  const createRes = await driveRequest('/drive/v3/files', auth, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] })
  });
  const createData = await createRes.json();
  return createData.id;
}

async function getOrCreateCachedSubfolder(
  auth: DriveAuthSession,
  parentId: string,
  name: string,
  cacheKey: string,
  cache: Map<string, string>
): Promise<string> {
  const existing = cache.get(cacheKey);
  if (existing) return existing;
  const created = await ensureSubfolder(auth, parentId, name);
  cache.set(cacheKey, created);
  return created;
}

async function resolveDocTargetFolder(
  auth: DriveAuthSession,
  magpieFolderId: string,
  doc: any,
  projectMap: Map<string, string>,
  subfolderCache: Map<string, string>
): Promise<string> {
  if (!doc.projectId) return magpieFolderId;
  const projectName = projectMap.get(doc.projectId);
  if (!projectName) return magpieFolderId;

  const projectSubId = await getOrCreateCachedSubfolder(
    auth, magpieFolderId, sanitizeSegment(projectName), doc.projectId, subfolderCache
  );
  const leaf = folderForDocument({
    url: doc.url,
    title: doc.title,
    isResearchSource: doc.isResearchSource,
    frontmatterType: frontmatterType(doc.content || ''),
  });
  return getOrCreateCachedSubfolder(
    auth, projectSubId, leaf, `${doc.projectId}/${leaf}`, subfolderCache
  );
}

async function uploadDocWithFallback(
  auth: DriveAuthSession,
  targetFolderId: string,
  fileName: string,
  doc: { content: string; driveFileId?: string }
): Promise<string> {
  try {
    return await uploadMarkdown(auth, targetFolderId, fileName, doc.content, doc.driveFileId);
  } catch (err) {
    if (!doc.driveFileId) throw err;
    return uploadMarkdown(auth, targetFolderId, fileName, doc.content);
  }
}

async function runSyncToDrivePass(opts: SyncRunOptions): Promise<Record<string, unknown>> {
  const auth = await createAuthSession(opts.interactive);
  const magpieFolderId = await ensureFolder(auth, opts.allowCreateDuplicate);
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
      const targetFolderId = await resolveDocTargetFolder(auth, magpieFolderId, doc, projectMap, subfolderCache);
      const driveFileId = await uploadDocWithFallback(auth, targetFolderId, fileName, doc);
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

export function handleSyncToDrive(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const opts: SyncRunOptions = {
    interactive: !!(request?.interactive),
    allowCreateDuplicate: !!(request?.allowCreateDuplicate),
  };
  return driveQueue.enqueueSync(opts, runSyncToDrivePass);
}

async function findProjectSubfolderId(
  auth: DriveAuthSession,
  rootId: string,
  projectId: string
): Promise<string | null> {
  const project = await getProject(projectId).catch(() => null);
  const name = project?.title;
  if (!name) return null;
  return findFolderByQuery(auth, buildDriveFolderSearchQuery(sanitizeSegment(name), rootId));
}

async function listProjectMarkdown(
  auth: DriveAuthSession,
  subfolderId: string | null,
): Promise<DriveMarkdownSummary[]> {
  if (!subfolderId) return [];
  const tree = await listDriveTree(auth, subfolderId, isVisibleDriveFolder);
  return tree
    .filter(f => isMarkdownFileName(f.name))
    .map(f => ({ id: f.id, name: f.name, createdTime: f.createdTime }));
}

async function downloadAndSaveDriveMarkdown(
  auth: DriveAuthSession,
  projectId: string | null,
  file: { id: string; name: string; createdTime?: string }
): Promise<void> {
  const contentRes = await driveRequest(`/drive/v3/files/${file.id}?alt=media`, auth);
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

  if (projectId) {
    await linkDocumentToProject(projectId, docId);
    await addChunksToVectorStore(projectId, savedChunks);
  }
}

export function handleImportFromDrive(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return driveQueue.withLock(async () => {
    const auth = await createAuthSession(false);
    const rootFolderId = await ensureFolder(auth, !!(request?.allowCreateDuplicate));
    const projectId = request.projectId as string;
    if (!projectId) throw new Error('projectId is required for importing');

    const wanted = Array.isArray(request.fileIds) ? new Set(request.fileIds as string[]) : null;
    const subfolderId = await findProjectSubfolderId(auth, rootFolderId, projectId);
    let allFiles = await listProjectMarkdown(auth, subfolderId);
    if (wanted) allFiles = allFiles.filter(f => wanted.has(f.id));

    const known = await getKnownDriveFileIds();
    const skipped = allFiles.filter(f => known.has(f.id)).length;
    allFiles = allFiles.filter(f => !known.has(f.id));

    let imported = 0;
    reportSyncProgress(allFiles.length ? `Importing 0/${allFiles.length} from Drive…` : 'Nothing new to import.');

    await runBoundedQueue(allFiles, 3, async (file) => {
      try {
        await downloadAndSaveDriveMarkdown(auth, projectId, file);
        imported++;
        reportSyncProgress(`Importing ${imported}/${allFiles.length} from Drive…`);
      } catch {
        // Skip files that fail to import
      }
    });

    return { imported, total: allFiles.length, skipped };
  });
}

async function listRootSubfolders(
  auth: DriveAuthSession,
  rootId: string
): Promise<Array<{ id: string; name: string }>> {
  const folders = await fetchAllDriveQueryFiles(
    auth,
    buildDriveChildrenQuery(rootId, true),
    'nextPageToken,files(id,name)'
  );
  return folders.filter(isVisibleDriveFolder);
}

async function listUnimportedSubfolderFiles(
  auth: DriveAuthSession,
  folderId: string,
  known: Set<string>
): Promise<Array<{ id: string; name: string; createdTime?: string }>> {
  const files = await listDriveTree(auth, folderId, isVisibleDriveFolder);
  return files.filter(f => isMarkdownFileName(f.name) && !known.has(f.id));
}

async function listUnimportedRootMarkdownFiles(
  auth: DriveAuthSession,
  rootId: string,
  known: Set<string>
): Promise<Array<{ id: string; name: string; createdTime?: string }>> {
  const files = await fetchAllDriveQueryFiles(
    auth,
    buildDriveDirectFilesQuery(rootId),
    'nextPageToken,files(id,name,createdTime)'
  );
  return files.filter(f => isMarkdownFileName(f.name) && !known.has(f.id));
}

async function importReconcileFiles(
  auth: DriveAuthSession,
  projectId: string | null,
  mdFiles: Array<{ id: string; name: string; createdTime?: string }>,
  state: ReconcileState
): Promise<void> {
  for (const file of mdFiles) {
    try {
      await downloadAndSaveDriveMarkdown(auth, projectId, file);
      state.known.add(file.id);
      state.imported++;
      reportSyncProgress(`Restoring ${state.imported} from Drive…`);
    } catch (err) {
      state.errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function reconcileOneSubfolder(
  auth: DriveAuthSession,
  folder: { id: string; name: string },
  state: ReconcileState
): Promise<void> {
  let projectId = state.byTitle.get(folder.name.toLowerCase());
  if (!projectId) {
    projectId = await createProject(folder.name);
    state.byTitle.set(folder.name.toLowerCase(), projectId);
    state.projectsCreated++;
  }

  const mdFiles = await listUnimportedSubfolderFiles(auth, folder.id, state.known);
  await importReconcileFiles(auth, projectId, mdFiles, state);
}

/**
 * Two-way reconcile: pull EVERY project (and root-level `.md` files) back from Drive.
 */
export function handleReconcileFromDrive(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return driveQueue.withLock(async () => {
    const auth = await createAuthSession(!!(request?.interactive));
    const rootId = await ensureFolder(auth, !!(request?.allowCreateDuplicate));
    reportSyncProgress('Scanning Drive…');

    const subfolders = await listRootSubfolders(auth, rootId);
    const projects = await listProjects();
    const state: ReconcileState = {
      byTitle: new Map(projects.map(p => [p.title.toLowerCase(), p.id])),
      known: await getKnownDriveFileIds(),
      imported: 0,
      projectsCreated: 0,
      errors: [],
    };

    for (const folder of subfolders) {
      await reconcileOneSubfolder(auth, folder, state);
    }

    const rootMdFiles = await listUnimportedRootMarkdownFiles(auth, rootId, state.known);
    await importReconcileFiles(auth, null, rootMdFiles, state);

    reportSyncProgress(state.imported ? `Restored ${state.imported} document(s) from Drive.` : 'Everything already in sync.');
    return {
      imported: state.imported,
      projectsCreated: state.projectsCreated,
      folders: subfolders.length,
      errors: state.errors
    };
  });
}

/**
 * Create the Drive subfolder for a project up front.
 */
export function handleEnsureProjectSubfolder(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return driveQueue.withLock(async () => {
    const projectId = typeof request?.projectId === 'string' ? request.projectId : '';
    if (!projectId) return { ok: false };
    try {
      const project = await getProject(projectId);
      if (!project?.title) return { ok: false };
      const auth = await createAuthSession(false);
      const rootId = await ensureFolder(auth, !!(request?.allowCreateDuplicate));
      const subId = await ensureSubfolder(auth, rootId, sanitizeSegment(project.title));
      for (const name of PROJECT_FOLDERS) {
        await ensureSubfolder(auth, subId, name).catch(() => {});
      }
      return { ok: true, subId };
    } catch {
      return { ok: false };
    }
  });
}

export async function handleListDriveFiles(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const auth = await createAuthSession(false);
  const rootId = await ensureFolder(auth, !!(request?.allowCreateDuplicate));
  const projectId = typeof request?.projectId === 'string' ? request.projectId : undefined;

  let files: Array<{ id: string; name: string; createdTime: string }>;
  if (projectId) {
    const subfolderId = await findProjectSubfolderId(auth, rootId, projectId);
    files = await listProjectMarkdown(auth, subfolderId);
  } else {
    files = (await listDriveTree(auth, rootId, isVisibleDriveFolder))
      .filter(f => isMarkdownFileName(f.name))
      .map(f => ({ id: f.id, name: f.name, createdTime: f.createdTime }));
  }

  const known = await getKnownDriveFileIds();
  return { files: files.map(f => ({ ...f, alreadyImported: known.has(f.id) })) };
}

export function handleResetSyncStatus(): Promise<Record<string, unknown>> {
  return driveQueue.withLock(async () => {
    const resetCount = await resetSyncStatus();
    return { resetCount };
  });
}

export async function handleSyncStatus(): Promise<Record<string, unknown>> {
  const stats = await getSyncStats();
  const s = await chrome.storage.local.get(['lastDriveSyncAt']);
  return { ...stats, lastSyncAt: (s.lastDriveSyncAt as string) || null };
}
