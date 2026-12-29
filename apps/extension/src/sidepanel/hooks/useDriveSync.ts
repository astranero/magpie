import { useCallback, useEffect, useRef, useState } from 'react';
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
}

export interface DriveActionCtx extends UseDriveSyncArgs {
  setAuthed: React.Dispatch<React.SetStateAction<boolean>>;
  setSyncing: React.Dispatch<React.SetStateAction<boolean>>;
  setSyncStatus: React.Dispatch<React.SetStateAction<string>>;
  setDriveFiles: React.Dispatch<React.SetStateAction<DriveFile[] | null>>;
  setProfile: React.Dispatch<React.SetStateAction<DriveProfile | null>>;
}

function fetchGoogleProfile(
  token: string,
  setProfile: (p: DriveProfile | null) => void,
  onUnauthorized?: () => void
): void {
  fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  })
    .then(async (r) => {
      if (r.status === 401) {
        await msg('CLEAR_OAUTH_TOKEN').catch(() => {});
        setProfile(null);
        onUnauthorized?.();
        return;
      }
      if (!r.ok) return;
      const d = (await r.json()) as { email?: string; name?: string; picture?: string };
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
  showToast: ShowToastFn
): boolean {
  if (!res.success) {
    showToast('error', (res.error as string) || fallbackError);
    return false;
  }
  const synced = Number(res.synced) || 0;
  const total = Number(res.total) || 0;
  const errors = Array.isArray(res.errors) ? res.errors.map(String).filter(Boolean) : [];
  if (errors.length > 0) {
    showToast('error', formatSyncErrorToast(verb, synced, total, errors));
    return synced > 0;
  }
  if (synced > 0) {
    showToast('success', `✓ ${verb} ${synced}/${total || synced} documents to Drive`);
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

function formatReconcileToast(imported: number, projectsCreated: number): string {
  if (imported <= 0) return 'Drive is already in sync with your local library.';
  const docSuffix = imported === 1 ? '' : 's';
  const wsSuffix = projectsCreated === 1 ? '' : 's';
  const intoPart = projectsCreated ? ` into ${projectsCreated} workspace${wsSuffix}` : '';
  return `✓ Restored ${imported} document${docSuffix} from Drive${intoPart}`;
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
    if (showSyncResultToast(res, 'Synced', 'Sync failed — sign in to Google in Settings', ctx.showToast)) {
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

async function runReconcileFromDrive(ctx: DriveActionCtx): Promise<void> {
  ctx.setImporting(true);
  ctx.setSyncStatus('Restoring from Drive…');
  try {
    const res = await msg('RECONCILE_FROM_DRIVE', { interactive: true });
    if (!res.success) { ctx.showToast('error', (res.error as string) || 'Could not restore from Drive.'); return; }
    const imported = Number(res.imported) || 0;
    const projectsCreated = Number(res.projectsCreated) || 0;
    ctx.showToast(imported > 0 ? 'success' : 'info', formatReconcileToast(imported, projectsCreated));
    if (ctx.activeProjectId) void ctx.loadDocuments(ctx.activeProjectId);
  } catch (e: unknown) {
    ctx.showToast('error', (e as Error)?.message || 'Could not restore from Drive.');
  } finally {
    ctx.setImporting(false);
    ctx.setSyncStatus('');
  }
}

async function runDriveLogin(ctx: DriveActionCtx): Promise<void> {
  if (!(await ensureIdentityPermission(ctx.showToast))) return;
  const res = await msg('GET_OAUTH_TOKEN_INTERACTIVE');
  if (res.success && res.token) {
    ctx.setAuthed(true);
    fetchGoogleProfile(res.token as string, ctx.setProfile, () => ctx.setAuthed(false));
    runReconcileFromDrive(ctx).then(() => runSyncToDrive(ctx)).catch(() => {});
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

async function executeDriveImport(ctx: DriveActionCtx, fileIds: string[]): Promise<void> {
  ctx.setDriveFiles(null);
  if (!ctx.activeProjectId) return;
  ctx.setImporting(true);
  ctx.setSyncStatus(`Importing 0/${fileIds.length} from Drive…`);
  try {
    const res = await msg('IMPORT_FROM_DRIVE', { projectId: ctx.activeProjectId, fileIds });
    if (!res.success) { ctx.showToast('error', (res.error as string) || 'Import failed'); return; }
    const n = Number(res.imported) || 0;
    const msgText = n > 0
      ? `✓ Imported ${n} document${n === 1 ? '' : 's'} from Drive`
      : 'Nothing new to import — Drive matches your library.';
    ctx.showToast(n > 0 ? 'success' : 'info', msgText);
    if (n > 0) void ctx.loadDocuments(ctx.activeProjectId);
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

  const ctxRef = useRef<DriveActionCtx>({ ...args, setAuthed, setSyncing, setSyncStatus, setDriveFiles, setProfile });
  ctxRef.current = { ...args, setAuthed, setSyncing, setSyncStatus, setDriveFiles, setProfile };

  useEffect(() => {
    msg('GET_OAUTH_TOKEN_SILENT').then((res) => {
      if (res.success && res.token) {
        setAuthed(true);
        fetchGoogleProfile(res.token as string, setProfile, () => setAuthed(false));
      }
    });
  }, []);

  const login = useCallback(() => runDriveLogin(ctxRef.current), []);
  const logout = useCallback(async () => { await msg('CLEAR_OAUTH_TOKEN'); setAuthed(false); setProfile(null); }, []);
  const syncToDrive = useCallback(() => runSyncToDrive(ctxRef.current), []);
  const forceResync = useCallback(() => runForceResync(ctxRef.current), []);
  const importFromDrive = useCallback(() => runImportFromDrive(ctxRef.current), []);
  const reconcileFromDrive = useCallback(() => runReconcileFromDrive(ctxRef.current), []);
  const runDriveImport = useCallback((fileIds: string[]) => executeDriveImport(ctxRef.current, fileIds), []);

  return {
    authed, syncing, syncStatus, setSyncStatus, driveFiles, setDriveFiles, profile,
    login, logout, syncToDrive, forceResync, importFromDrive, reconcileFromDrive, runDriveImport,
  };
}
