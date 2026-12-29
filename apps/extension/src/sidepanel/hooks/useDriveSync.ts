import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { TFunction } from 'i18next';
import i18n from '../../i18n';
import type { DriveFile } from '@/sidepanel/components/DriveImportDialog';
import { msg, type ShowToastFn } from './sidepanelUtils';

export interface DriveProfile {
  name: string;
  email: string;
  picture: string;
}

interface UseDriveSyncArgs {
  activeProjectId: string;
  showToast: ShowToastFn;
  loadDocuments: (projectId: string) => Promise<void>;
  setImporting: React.Dispatch<React.SetStateAction<boolean>>;
  t?: TFunction;
}

export interface DriveActionCtx extends UseDriveSyncArgs {
  setAuthed: React.Dispatch<React.SetStateAction<boolean>>;
  setSyncing: React.Dispatch<React.SetStateAction<boolean>>;
  setSyncStatus: React.Dispatch<React.SetStateAction<string>>;
  setDriveFiles: React.Dispatch<React.SetStateAction<DriveFile[] | null>>;
  setProfile: React.Dispatch<React.SetStateAction<DriveProfile | null>>;
}

function translate(t: TFunction | undefined, key: string, opts?: Record<string, unknown>): string {
  return t ? String(t(key, opts)) : String(i18n.t(key, opts));
}

function fetchGoogleProfile(
  token: string,
  setProfile: (p: DriveProfile | null) => void,
  onUnauthorized?: () => void,
  isStale?: () => boolean
): void {
  fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  })
    .then(async (r) => {
      if (isStale?.()) return;
      if (r.status === 401) {
        await msg('CLEAR_OAUTH_TOKEN').catch(() => {});
        if (isStale?.()) return;
        setProfile(null);
        onUnauthorized?.();
        return;
      }
      if (!r.ok) return;
      const d = (await r.json()) as { email?: string; name?: string; picture?: string };
      if (isStale?.()) return;
      if (d.email) setProfile({ name: d.name || 'User', email: d.email, picture: d.picture || '' });
    })
    .catch(() => {});
}

async function ensureIdentityPermission(showToast: ShowToastFn): Promise<boolean> {
  try {
    const has = await chrome.permissions.contains({ permissions: ['identity'] });
    if (has) return true;
    const granted = await chrome.permissions.request({ permissions: ['identity'] });
    if (!granted) {
      showToast('error', 'Google sign-in needs the “identity” permission — it wasn’t granted.');
      return false;
    }
  } catch { /* older Chrome without runtime optional perms */ }
  return true;
}

function extractErrors(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
}

function formatSyncErrorToast(
  verb: 'Synced' | 'Resynced',
  synced: number,
  total: number,
  errors: string[]
): string {
  const count = errors.length;
  const first = errors[0];
  if (synced > 0) {
    const denom = total || synced + count;
    return `${verb} ${synced}/${denom} documents — ${count} failed: ${first}`;
  }
  const label = verb === 'Resynced' ? 'Resync' : 'Sync';
  return `${label} failed (${count} error${count === 1 ? '' : 's'}): ${first}`;
}

export function showSyncResultToast(
  res: Record<string, unknown>,
  verb: 'Synced' | 'Resynced',
  fallbackError: string,
  showToast: ShowToastFn,
  t?: TFunction
): boolean {
  if (!res.success) {
    showToast('error', (res.error as string) || fallbackError);
    return false;
  }
  const synced = Number(res.synced) || 0;
  const total = Number(res.total) || 0;
  const errors = extractErrors(res.errors);
  if (errors.length > 0) {
    showToast('error', formatSyncErrorToast(verb, synced, total, errors));
    return synced > 0;
  }
  if (synced > 0) {
    const denom = total || synced;
    const text = verb === 'Synced'
      ? `✓ ${translate(t, 'toast.syncSuccess', { synced, total: denom })}`
      : `✓ ${verb} ${synced}/${denom} documents to Drive`;
    showToast('success', text);
    return true;
  }
  if (total > 0) {
    const label = verb === 'Resynced' ? 'Resync' : 'Sync';
    showToast('error', `${label} failed — 0/${total} documents uploaded.`);
    return false;
  }
  showToast('info', 'Nothing to sync — every document is already up to date in Drive.');
  return true;
}

function formatImportErrorToast(
  imported: number,
  total: number,
  failed: number,
  firstError?: string
): string {
  const detail = firstError ? `: ${firstError}` : '.';
  if (imported === 0) return `Failed to import ${failed} selected file(s) from Drive${detail}`;
  const denom = total || imported + failed;
  return `Imported ${imported}/${denom} document${denom === 1 ? '' : 's'} from Drive — ${failed} failed${detail}`;
}

export function showImportResultToast(
  res: Record<string, unknown>,
  showToast: ShowToastFn
): boolean {
  if (!res.success) {
    showToast('error', (res.error as string) || 'Import failed');
    return false;
  }
  const imported = Number(res.imported) || 0;
  const total = Number(res.total) || 0;
  const skipped = Number(res.skipped) || 0;
  const errors = extractErrors(res.errors);
  const failed = Math.max(errors.length, Math.max(0, total - imported - skipped));
  if (failed > 0) {
    showToast('error', formatImportErrorToast(imported, total, failed, errors[0]));
    return imported > 0;
  }
  if (imported > 0) {
    showToast('success', `✓ Imported ${imported} document${imported === 1 ? '' : 's'} from Drive`);
    return true;
  }
  showToast('info', 'Nothing new to import — Drive matches your library.');
  return false;
}

function formatReconcileToast(imported: number, projectsCreated: number): string {
  if (imported <= 0) return 'Drive is already in sync with your local library.';
  const docSuffix = imported === 1 ? '' : 's';
  const wsSuffix = projectsCreated === 1 ? '' : 's';
  const intoPart = projectsCreated ? ` into ${projectsCreated} workspace${wsSuffix}` : '';
  return `✓ Restored ${imported} document${docSuffix} from Drive${intoPart}`;
}

export function showReconcileResultToast(
  res: Record<string, unknown>,
  showToast: ShowToastFn
): boolean {
  if (!res.success) {
    showToast('error', (res.error as string) || 'Could not restore from Drive.');
    return false;
  }
  const imported = Number(res.imported) || 0;
  const projectsCreated = Number(res.projectsCreated) || 0;
  const errors = extractErrors(res.errors);
  if (errors.length > 0) {
    const count = errors.length;
    const first = errors[0];
    if (imported > 0) {
      const docSuffix = imported === 1 ? '' : 's';
      showToast('error', `Restored ${imported} document${docSuffix} from Drive — ${count} failed: ${first}`);
      return true;
    }
    showToast('error', `Restore from Drive failed (${count} error${count === 1 ? '' : 's'}): ${first}`);
    return false;
  }
  showToast(imported > 0 ? 'success' : 'info', formatReconcileToast(imported, projectsCreated));
  return true;
}

function formatLoginError(rawError: unknown): string {
  const err = String(rawError || '');
  const needsSetup = /client id|oauth2|not granted|invalid|configured/i.test(err);
  return needsSetup
    ? 'Google sign-in isn’t configured yet — see docs/DRIVE-SETUP.md (one-time).'
    : `Sign-in failed — ${err || 'try again'}`;
}

async function clearCachedDriveFolderId(): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.remove('driveFolderId');
  }
}

export async function runSyncToDrive(ctx: DriveActionCtx): Promise<void> {
  ctx.setSyncing(true);
  ctx.setSyncStatus('Uploading to Drive…');
  try {
    const res = await msg('SYNC_TO_DRIVE', { interactive: true });
    const fallbackError = translate(ctx.t, 'toast.syncFailed');
    if (showSyncResultToast(res, 'Synced', fallbackError, ctx.showToast, ctx.t)) {
      if (ctx.activeProjectId) void ctx.loadDocuments(ctx.activeProjectId);
    }
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Sync failed');
  } finally {
    ctx.setSyncing(false);
    ctx.setSyncStatus('');
  }
}

export async function runForceResync(ctx: DriveActionCtx): Promise<void> {
  ctx.setSyncing(true);
  try {
    await clearCachedDriveFolderId();
    const resetRes = await msg('RESET_SYNC_STATUS');
    if (!resetRes.success) { ctx.showToast('error', (resetRes.error as string) || 'Reset failed'); return; }
    const queued = Number(resetRes.resetCount) || 0;
    ctx.setSyncStatus(queued > 0 ? `Re-uploading ${queued} document${queued === 1 ? '' : 's'}…` : 'Checking Drive…');
    const res = await msg('SYNC_TO_DRIVE', { interactive: true });
    if (showSyncResultToast(res, 'Resynced', 'Sync failed', ctx.showToast)) {
      if (ctx.activeProjectId) void ctx.loadDocuments(ctx.activeProjectId);
    }
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Resync failed');
  } finally {
    ctx.setSyncing(false);
    ctx.setSyncStatus('');
  }
}

export async function runReconcileFromDrive(ctx: DriveActionCtx): Promise<boolean> {
  ctx.setImporting(true);
  ctx.setSyncStatus('Restoring from Drive…');
  try {
    const res = await msg('RECONCILE_FROM_DRIVE', { interactive: true });
    const ok = showReconcileResultToast(res, ctx.showToast);
    if (ok && ctx.activeProjectId) void ctx.loadDocuments(ctx.activeProjectId);
    return ok;
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Could not restore from Drive.');
    return false;
  } finally {
    ctx.setImporting(false);
    ctx.setSyncStatus('');
  }
}

export async function runDriveLogin(
  getCtx: () => DriveActionCtx,
  authGenRef: MutableRefObject<number>
): Promise<void> {
  const gen = ++authGenRef.current;
  const isStale = () => authGenRef.current !== gen;
  if (!(await ensureIdentityPermission(getCtx().showToast))) return;
  if (isStale()) return;
  const res = await msg('GET_OAUTH_TOKEN_INTERACTIVE');
  if (isStale()) return;
  const ctx = getCtx();
  if (res.success && res.token) {
    ctx.setAuthed(true);
    fetchGoogleProfile(
      res.token as string,
      ctx.setProfile,
      () => {
        if (!isStale()) authGenRef.current++;
        getCtx().setAuthed(false);
      },
      isStale
    );
    const reconciled = await runReconcileFromDrive(getCtx());
    if (!reconciled || isStale()) return;
    await runSyncToDrive(getCtx());
  } else {
    ctx.showToast('error', formatLoginError(res.error));
  }
}

async function runImportFromDrive(ctx: DriveActionCtx): Promise<void> {
  if (!ctx.activeProjectId) { ctx.showToast('error', 'Select a workspace first — imported documents are linked to one.'); return; }
  ctx.setImporting(true);
  ctx.setSyncStatus('Reading your Drive folder…');
  try {
    const res = await msg('LIST_DRIVE_FILES', { projectId: ctx.activeProjectId });
    if (!res.success) { ctx.showToast('error', (res.error as string) || 'Could not read Drive — sign in to Google in Settings'); return; }
    const files = ((res.files as DriveFile[]) || []).filter((f) => /\.md$/i.test(f.name || ''));
    if (files.length === 0) { ctx.showToast('info', 'No Markdown files found in this workspace’s Drive folder.'); return; }
    ctx.setDriveFiles(files);
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Could not read Drive.');
  } finally {
    ctx.setImporting(false);
    ctx.setSyncStatus('');
  }
}

export async function executeDriveImport(ctx: DriveActionCtx, fileIds: string[]): Promise<void> {
  ctx.setDriveFiles(null);
  if (!ctx.activeProjectId) return;
  ctx.setImporting(true);
  ctx.setSyncStatus(`Importing 0/${fileIds.length} from Drive…`);
  try {
    const res = await msg('IMPORT_FROM_DRIVE', { projectId: ctx.activeProjectId, fileIds });
    if (showImportResultToast(res, ctx.showToast)) {
      void ctx.loadDocuments(ctx.activeProjectId);
    }
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Import failed');
  } finally {
    ctx.setImporting(false);
    ctx.setSyncStatus('');
  }
}

export function useDriveSync(args: UseDriveSyncArgs) {
  const [authed, setAuthed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState('');
  const [driveFiles, setDriveFiles] = useState<DriveFile[] | null>(null);
  const [profile, setProfile] = useState<DriveProfile | null>(null);

  const authGenRef = useRef(0);
  const ctxRef = useRef<DriveActionCtx>({ ...args, setAuthed, setSyncing, setSyncStatus, setDriveFiles, setProfile });
  ctxRef.current = { ...args, setAuthed, setSyncing, setSyncStatus, setDriveFiles, setProfile };

  useEffect(() => {
    const gen = authGenRef.current;
    const isStale = () => authGenRef.current !== gen;
    msg('GET_OAUTH_TOKEN_SILENT').then((res) => {
      if (isStale()) return;
      if (res.success && res.token) {
        setAuthed(true);
        fetchGoogleProfile(
          res.token as string,
          setProfile,
          () => {
            if (!isStale()) authGenRef.current++;
            setAuthed(false);
          },
          isStale
        );
      }
    });
  }, []);

  const login = useCallback(() => runDriveLogin(() => ctxRef.current, authGenRef), []);
  const logout = useCallback(async () => {
    authGenRef.current++;
    await msg('CLEAR_OAUTH_TOKEN');
    setAuthed(false);
    setProfile(null);
  }, []);
  const syncToDrive = useCallback(() => runSyncToDrive(ctxRef.current), []);
  const forceResync = useCallback(() => runForceResync(ctxRef.current), []);
  const importFromDrive = useCallback(() => runImportFromDrive(ctxRef.current), []);
  const reconcileFromDrive = useCallback(() => { void runReconcileFromDrive(ctxRef.current); }, []);
  const runDriveImport = useCallback((fileIds: string[]) => executeDriveImport(ctxRef.current, fileIds), []);

  return {
    authed, syncing, syncStatus, setSyncStatus, driveFiles, setDriveFiles, profile,
    login, logout, syncToDrive, forceResync, importFromDrive, reconcileFromDrive, runDriveImport,
  };
}
