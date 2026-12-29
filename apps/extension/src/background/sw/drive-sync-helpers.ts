// ─────────────────────────────────────────────
// Google Drive Sync — Pure Query, Path & Concurrency Helpers
// ─────────────────────────────────────────────

import { PROJECT_FOLDERS } from '../../lib/vault-layout';
import { splitFrontmatter } from '../../lib/frontmatter';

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
export function sanitizeSegment(name?: string | null): string {
  const cleaned = String(name ?? '')
    .replace(/[/\\?%*:|"<>]+/g, '-')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .substring(0, 120)
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  return cleaned || 'untitled';
}

function shortStableDocHash(docId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < docId.length; i++) {
    hash ^= docId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Build a sanitized `.md` filename that never collides with another document
 * in the same Drive folder (case-insensitive for macOS/Windows vaults).
 * `usedNames` maps lowercase filename -> owning docId.
 */
export function resolveUniqueMarkdownFileName(
  title: string | null | undefined,
  docId: string,
  usedNames: Map<string, string>
): string {
  const baseStem = sanitizeSegment(title);
  const baseFile = `${baseStem}.md`;
  const baseKey = baseFile.toLowerCase();
  const existingOwner = usedNames.get(baseKey);
  if (!existingOwner || existingOwner === docId) {
    usedNames.set(baseKey, docId);
    return baseFile;
  }

  const suffix = shortStableDocHash(docId || 'doc');
  const maxPrefixLen = Math.max(1, 120 - suffix.length - 1);
  const basePrefix = baseStem.substring(0, maxPrefixLen).replace(/[.\s-]+$/, '') || 'untitled';
  let candidate = `${basePrefix}-${suffix}.md`;
  let attempt = 2;
  while (usedNames.has(candidate.toLowerCase()) && usedNames.get(candidate.toLowerCase()) !== docId) {
    const extra = `-${suffix}-${attempt++}`;
    const prefix = baseStem.substring(0, Math.max(1, 120 - extra.length)).replace(/[.\s-]+$/, '') || 'untitled';
    candidate = `${prefix}${extra}.md`;
  }
  usedNames.set(candidate.toLowerCase(), docId);
  return candidate;
}

/** Generate a per-request multipart boundary guaranteed not to collide with payload content. */
export function createMultipartBoundary(content: string, metadataJson = ''): string {
  let boundary = '';
  do {
    const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    boundary = `----VESPER_${rand}`;
  } while (content.includes(boundary) || metadataJson.includes(boundary));
  return boundary;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1').trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

/** Extract an `http:` or `https:` `source:` URL from YAML frontmatter, or `''` when absent/invalid. */
export function extractFrontmatterSourceUrl(content: string): string {
  const { yaml } = splitFrontmatter(content || '');
  if (!yaml) return '';
  const match = yaml.match(/^source:\s*(.+)$/m);
  if (!match) return '';
  const candidate = unquoteYamlScalar(match[1]);
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : '';
  } catch {
    return '';
  }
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
