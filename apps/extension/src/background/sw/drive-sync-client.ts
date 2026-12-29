// ─────────────────────────────────────────────
// Google Drive OAuth & REST Transport Primitives
// ─────────────────────────────────────────────

import {
  type DriveAuthSession,
  buildDriveChildrenQuery,
  createMultipartBoundary,
} from './drive-sync-helpers';
import {
  clearFallbackDriveToken,
  getFallbackDriveToken,
  shouldFallbackFromGetAuthToken,
} from './drive-oauth-fallback';

export class DriveApiError extends Error {
  readonly status: number;

  constructor(status: number, statusText: string, body: string) {
    super(`Drive API ${status}: ${statusText}. ${body}`);
    this.name = 'DriveApiError';
    this.status = status;
  }
}

export function isDriveNotFoundError(err: unknown): boolean {
  if (err instanceof DriveApiError) return err.status === 404;
  if (typeof err === 'object' && err !== null && 'status' in err && (err as { status?: unknown }).status === 404) {
    return true;
  }
  return err instanceof Error && /\bDrive API 404\b/.test(err.message);
}

export interface DriveFileEntry {
  id: string;
  name: string;
  mimeType: string;
  createdTime: string;
  parents?: string[];
}

async function removeCachedToken(token: string): Promise<void> {
  await clearFallbackDriveToken().catch(() => {});
  if (!chrome.identity?.removeCachedAuthToken) return;
  await new Promise<void>((resolve) => {
    chrome.identity.removeCachedAuthToken({ token }, () => resolve());
  });
}

export function getToken(interactive: boolean): Promise<string> {
  const hasWebAuth = typeof chrome.identity?.launchWebAuthFlow === 'function';
  if (!chrome.identity?.getAuthToken) {
    if (hasWebAuth) {
      return getFallbackDriveToken(interactive);
    }
    return Promise.reject(
      new Error('Google sign-in is not available. Grant the optional identity permission.')
    );
  }
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (!chrome.runtime.lastError && token) {
        resolve(token);
        return;
      }
      const errMsg = chrome.runtime.lastError?.message || 'Not authenticated';
      if (hasWebAuth && shouldFallbackFromGetAuthToken(errMsg)) {
        getFallbackDriveToken(interactive).then(resolve, reject);
        return;
      }
      reject(new Error(errMsg));
    });
  });
}

export async function createAuthSession(interactive: boolean): Promise<DriveAuthSession> {
  return { token: await getToken(interactive), interactive };
}

export async function clearToken(): Promise<void> {
  try {
    const token = await getToken(false);
    await removeCachedToken(token);
    await fetch(`https://accounts.google.com/o/oauth2/revoke?token=${token}`).catch(() => {});
  } catch {
    // No token cached
  }
}

async function executeDriveFetch(path: string, token: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? AbortSignal.timeout(45_000);
  try {
    return await fetch(`https://www.googleapis.com${path}`, {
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
}

export async function driveRequest(
  path: string,
  auth: DriveAuthSession,
  init?: RequestInit
): Promise<Response> {
  let res = await executeDriveFetch(path, auth.token, init);
  if (res.status === 401) {
    await removeCachedToken(auth.token);
    const freshToken = await getToken(auth.interactive);
    auth.token = freshToken;
    res = await executeDriveFetch(path, freshToken, init);
    if (res.status === 401) {
      await removeCachedToken(freshToken);
    }
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new DriveApiError(res.status, res.statusText, body);
  }
  return res;
}

export async function findFolderByQuery(auth: DriveAuthSession, query: string): Promise<string | null> {
  const q = encodeURIComponent(query);
  const res = await driveRequest(`/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime asc`, auth);
  const data = await res.json();
  return data.files?.[0]?.id ?? null;
}

export async function fetchAllDriveQueryFiles(
  auth: DriveAuthSession,
  query: string,
  fields = 'nextPageToken,files(id,name,mimeType,createdTime,parents)'
): Promise<DriveFileEntry[]> {
  const encodedQuery = encodeURIComponent(query);
  const results: DriveFileEntry[] = [];
  let pageToken: string | undefined;
  do {
    const params =
      `q=${encodedQuery}&fields=${fields}&orderBy=createdTime desc&pageSize=1000` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const res = await driveRequest(`/drive/v3/files?${params}`, auth);
    const data = await res.json();
    if (Array.isArray(data.files)) results.push(...data.files);
    pageToken = data.nextPageToken || undefined;
  } while (pageToken);
  return results;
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
export async function listDriveTree(
  auth: DriveAuthSession,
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

    const files = await fetchAllDriveQueryFiles(auth, buildDriveChildrenQuery(parentId));
    classifyFolderEntries(files, out, toScan, onFolder);
  }
  return out;
}

async function ensureFileParentMatches(
  auth: DriveAuthSession,
  fileId: string,
  targetFolderId: string,
  currentParents: unknown
): Promise<void> {
  if (!Array.isArray(currentParents)) return;
  const parents = currentParents.filter((p): p is string => typeof p === 'string' && p.length > 0);
  if (parents.length === 1 && parents[0] === targetFolderId) return;

  const params = new URLSearchParams({ fields: 'id' });
  if (!parents.includes(targetFolderId)) {
    params.set('addParents', targetFolderId);
  }
  const toRemove = parents.filter((p) => p !== targetFolderId);
  if (toRemove.length > 0) {
    params.set('removeParents', toRemove.join(','));
  }

  await driveRequest(`/drive/v3/files/${fileId}?${params.toString()}`, auth, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
}

export async function uploadMarkdown(
  auth: DriveAuthSession,
  folderId: string,
  fileName: string,
  content: string,
  existingFileId?: string
): Promise<string> {
  const metadata: Record<string, unknown> = existingFileId
    ? { name: fileName, mimeType: 'text/markdown' }
    : { name: fileName, mimeType: 'text/markdown', parents: [folderId] };
  const metadataJson = JSON.stringify(metadata);
  const boundary = createMultipartBoundary(content, metadataJson);

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    metadataJson +
    `\r\n--${boundary}\r\n` +
    `Content-Type: text/markdown; charset=UTF-8\r\n\r\n` +
    content +
    `\r\n--${boundary}--`;

  const path = existingFileId
    ? `/upload/drive/v3/files/${existingFileId}?uploadType=multipart&fields=id,parents`
    : '/upload/drive/v3/files?uploadType=multipart';

  const res = await driveRequest(path, auth, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  const data = await res.json();
  const fileId = (data.id as string) || existingFileId || '';
  if (existingFileId && fileId) {
    await ensureFileParentMatches(auth, fileId, folderId, data.parents);
  }
  return fileId;
}

export async function runBoundedQueue<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < items.length) {
      await task(items[idx++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}
