// ─────────────────────────────────────────────
// Google Drive Sync — Pure Query, Path & Concurrency Helpers
// ─────────────────────────────────────────────

import { PROJECT_FOLDERS } from '../../lib/vault-layout';

export interface DriveAuthSession {
  token: string;
  interactive: boolean;
}

export interface SyncRunOptions {
  interactive: boolean;
  allowCreateDuplicate: boolean;
}

const VAULT_FOLDER_SET = new Set<string>(PROJECT_FOLDERS);

/** Escape backslashes and single quotes for Google Drive API `q` string literals. */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Keep one path segment (folder or filename stem) safe across OSes and Drive. */
export function sanitizeSegment(name: string): string {
  return (name || '')
    .replace(/[/\\?%*:|"<>]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .substring(0, 120)
    .trim() || 'untitled';
}

/** True for visible non-dot Drive folders (always includes vault PROJECT_FOLDERS, skips .obsidian/.trash/.git). */
export function isVisibleDriveFolder(folder: { name?: string }): boolean {
  const name = folder.name || '';
  if (!name) return false;
  if (VAULT_FOLDER_SET.has(name)) return true;
  return !name.startsWith('.');
}

/** True when a Drive filename ends with `.md` (case-insensitive). */
export function isMarkdownFileName(name?: string): boolean {
  return /\.md$/i.test(name || '');
}

/** Build an escaped Drive `q` query searching for a non-trashed folder by name. */
export function buildDriveFolderSearchQuery(folderName: string, parentId?: string): string {
  const escapedName = escapeDriveQueryLiteral(folderName);
  const parentClause = parentId ? ` and '${escapeDriveQueryLiteral(parentId)}' in parents` : '';
  return `name='${escapedName}' and mimeType='application/vnd.google-apps.folder'${parentClause} and trashed=false`;
}

/** Build an escaped Drive `q` query listing direct children (optionally folders only) of a folder. */
export function buildDriveChildrenQuery(parentId: string, foldersOnly = false): string {
  const escapedParent = escapeDriveQueryLiteral(parentId);
  const mimeClause = foldersOnly ? " and mimeType='application/vnd.google-apps.folder'" : '';
  return `'${escapedParent}' in parents${mimeClause} and trashed=false`;
}

/** Build an escaped Drive `q` query listing direct non-folder files of a folder. */
export function buildDriveDirectFilesQuery(parentId: string): string {
  const escapedParent = escapeDriveQueryLiteral(parentId);
  return `'${escapedParent}' in parents and mimeType!='application/vnd.google-apps.folder' and trashed=false`;
}

/**
 * In-memory FIFO lock + coalesced single-flight sync scheduler so concurrent
 * Drive sync, reconcile, import, and reset calls never race or create duplicates.
 */
export function createDriveOperationQueue() {
  let lockTail: Promise<void> = Promise.resolve();
  let activeSyncRunning = false;
  let queuedSyncPromise: Promise<Record<string, unknown>> | null = null;
  let queuedSyncOpts: SyncRunOptions | null = null;

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = lockTail.then(fn, fn);
    lockTail = run.then(() => undefined, () => undefined);
    return run;
  }

  function enqueueSync(
    opts: SyncRunOptions,
    runner: (resolvedOpts: SyncRunOptions) => Promise<Record<string, unknown>>
  ): Promise<Record<string, unknown>> {
    if (!activeSyncRunning) {
      activeSyncRunning = true;
      return withLock(async () => {
        try {
          return await runner(opts);
        } finally {
          activeSyncRunning = false;
        }
      });
    }

    if (queuedSyncOpts) {
      queuedSyncOpts.interactive = queuedSyncOpts.interactive || opts.interactive;
      queuedSyncOpts.allowCreateDuplicate = queuedSyncOpts.allowCreateDuplicate || opts.allowCreateDuplicate;
    }

    if (!queuedSyncPromise) {
      queuedSyncOpts = { ...opts };
      queuedSyncPromise = withLock(async () => {
        const nextOpts = queuedSyncOpts ?? opts;
        queuedSyncPromise = null;
        queuedSyncOpts = null;
        activeSyncRunning = true;
        try {
          return await runner(nextOpts);
        } finally {
          activeSyncRunning = false;
        }
      });
    }
    return queuedSyncPromise;
  }

  return { withLock, enqueueSync };
}
