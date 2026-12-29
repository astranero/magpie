import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../../i18n';
import {
  executeDriveImport,
  runDriveLogin,
  runForceResync,
  runReconcileFromDrive,
  runSyncToDrive,
  showImportResultToast,
  showSyncResultToast,
  type DriveActionCtx,
} from '../useDriveSync';

const originalChrome = globalThis.chrome;

function makeDriveCtx(overrides: Partial<DriveActionCtx> = {}) {
  const toasts: Array<{ type: string; text: string }> = [];
  const loadDocuments = vi.fn(async (_projectId: string) => {});
  const ctx: DriveActionCtx = {
    activeProjectId: 'proj-1',
    showToast: (type, text) => { toasts.push({ type, text }); },
    loadDocuments,
    setImporting: vi.fn(),
    setAuthed: vi.fn(),
    setSyncing: vi.fn(),
    setSyncStatus: vi.fn(),
    setDriveFiles: vi.fn(),
    setProfile: vi.fn(),
    ...overrides,
  };
  return { ctx, toasts, loadDocuments };
}

function mockRuntimeSendMessage(
  responder: (msg: Record<string, unknown>) => Record<string, unknown>
): void {
  const sendMessage = vi.fn((payload: Record<string, unknown>, cb?: (res: unknown) => void) => {
    cb?.(responder(payload));
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: {
      runtime: { sendMessage, lastError: undefined },
      storage: { local: { remove: vi.fn(async () => {}) } },
    },
  });
}

afterEach(async () => {
  await i18n.changeLanguage('en');
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('showSyncResultToast (FILE-63-1)', () => {
  it('shows an error toast and returns false when all unsynced documents fail', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const ok = showSyncResultToast(
      { success: true, synced: 0, total: 2, errors: ['Doc A: quota exceeded', 'Doc B: 500'] },
      'Synced',
      'Sync failed',
      (type, text) => toasts.push({ type, text })
    );
    expect(ok).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('2 errors');
    expect(toasts[0].text).toContain('Doc A: quota exceeded');
    expect(toasts[0].text).not.toContain('Nothing to sync');
  });

  it('shows an error toast surfacing partial failures while returning true so synced docs refresh', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const ok = showSyncResultToast(
      { success: true, synced: 2, total: 3, errors: ['Doc C: network timeout'] },
      'Synced',
      'Sync failed',
      (type, text) => toasts.push({ type, text })
    );
    expect(ok).toBe(true);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('Synced 2/3');
    expect(toasts[0].text).toContain('1 failed');
    expect(toasts[0].text).toContain('Doc C: network timeout');
  });

  it('shows an error toast if total > 0 and synced === 0 even without error strings', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const ok = showSyncResultToast(
      { success: true, synced: 0, total: 4, errors: [] },
      'Resynced',
      'Sync failed',
      (type, text) => toasts.push({ type, text })
    );
    expect(ok).toBe(false);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('0/4');
  });

  it('shows info toast only when total === 0 and no errors exist', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const ok = showSyncResultToast(
      { success: true, synced: 0, total: 0, errors: [] },
      'Synced',
      'Sync failed',
      (type, text) => toasts.push({ type, text })
    );
    expect(ok).toBe(true);
    expect(toasts[0]).toEqual({
      type: 'info',
      text: 'Nothing to sync — every document is already up to date in Drive.',
    });
  });

  it('shows success toast when all unsynced documents succeed', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const ok = showSyncResultToast(
      { success: true, synced: 3, total: 3, errors: [] },
      'Synced',
      'Sync failed',
      (type, text) => toasts.push({ type, text })
    );
    expect(ok).toBe(true);
    expect(toasts[0].type).toBe('success');
    expect(toasts[0].text).toContain('Synced 3/3');
  });
});

describe('runSyncToDrive / runForceResync activeProjectId guard (FILE-63-2)', () => {
  it('does not call loadDocuments when activeProjectId is empty during runSyncToDrive', async () => {
    mockRuntimeSendMessage(() => ({ success: true, synced: 2, total: 2, errors: [] }));
    const { ctx, loadDocuments } = makeDriveCtx({ activeProjectId: '' });
    await runSyncToDrive(ctx);
    expect(loadDocuments).not.toHaveBeenCalled();
  });

  it('calls loadDocuments with activeProjectId when present during runSyncToDrive', async () => {
    mockRuntimeSendMessage(() => ({ success: true, synced: 1, total: 1, errors: [] }));
    const { ctx, loadDocuments } = makeDriveCtx({ activeProjectId: 'proj-42' });
    await runSyncToDrive(ctx);
    expect(loadDocuments).toHaveBeenCalledWith('proj-42');
  });

  it('does not call loadDocuments when all uploads fail in runSyncToDrive', async () => {
    mockRuntimeSendMessage(() => ({ success: true, synced: 0, total: 1, errors: ['Doc: 403'] }));
    const { ctx, loadDocuments, toasts } = makeDriveCtx({ activeProjectId: 'proj-42' });
    await runSyncToDrive(ctx);
    expect(loadDocuments).not.toHaveBeenCalled();
    expect(toasts[0].type).toBe('error');
  });

  it('does not call loadDocuments when activeProjectId is empty during runForceResync', async () => {
    mockRuntimeSendMessage((payload) => {
      if (payload.action === 'RESET_SYNC_STATUS') return { success: true, resetCount: 2 };
      return { success: true, synced: 2, total: 2, errors: [] };
    });
    const { ctx, loadDocuments } = makeDriveCtx({ activeProjectId: '' });
    await runForceResync(ctx);
    expect(loadDocuments).not.toHaveBeenCalled();
  });

  it('calls loadDocuments with activeProjectId when present during runForceResync', async () => {
    mockRuntimeSendMessage((payload) => {
      if (payload.action === 'RESET_SYNC_STATUS') return { success: true, resetCount: 2 };
      return { success: true, synced: 2, total: 2, errors: [] };
    });
    const { ctx, loadDocuments } = makeDriveCtx({ activeProjectId: 'proj-99' });
    await runForceResync(ctx);
    expect(loadDocuments).toHaveBeenCalledWith('proj-99');
  });
});

describe('runDriveLogin / runReconcileFromDrive chain guards (FILE-63-FILE-63-4)', () => {
  it('returns false from runReconcileFromDrive on failure and skips runSyncToDrive', async () => {
    const actions: string[] = [];
    const sendMessage = vi.fn((payload: Record<string, unknown>, cb?: (res: unknown) => void) => {
      actions.push(String(payload.action));
      if (payload.action === 'GET_OAUTH_TOKEN_INTERACTIVE') cb?.({ success: true, token: 'tok-1' });
      else if (payload.action === 'RECONCILE_FROM_DRIVE') cb?.({ success: false, error: 'Drive offline' });
      else cb?.({ success: true, synced: 0, total: 0, errors: [] });
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        permissions: { contains: vi.fn(async () => true) },
        runtime: { sendMessage, lastError: undefined },
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));

    const { ctx, toasts } = makeDriveCtx();
    const authGenRef = { current: 0 };
    await runDriveLogin(() => ctx, authGenRef);

    expect(actions).toEqual(['GET_OAUTH_TOKEN_INTERACTIVE', 'RECONCILE_FROM_DRIVE']);
    expect(toasts.some((t) => t.type === 'error' && t.text.includes('Drive offline'))).toBe(true);
    expect(await runReconcileFromDrive(ctx)).toBe(false);
  });

  it('cancels chained runSyncToDrive when user logs out while reconcile is in flight and uses fresh ctx', async () => {
    const actions: string[] = [];
    let resolveReconcile!: (res: unknown) => void;
    const sendMessage = vi.fn((payload: Record<string, unknown>, cb?: (res: unknown) => void) => {
      actions.push(String(payload.action));
      if (payload.action === 'GET_OAUTH_TOKEN_INTERACTIVE') cb?.({ success: true, token: 'tok-1' });
      else if (payload.action === 'RECONCILE_FROM_DRIVE') resolveReconcile = cb!;
      else cb?.({ success: true, synced: 1, total: 1, errors: [] });
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        permissions: { contains: vi.fn(async () => true) },
        runtime: { sendMessage, lastError: undefined },
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));

    const authGenRef = { current: 0 };
    const { ctx } = makeDriveCtx({ activeProjectId: 'proj-old' });
    const loginPromise = runDriveLogin(() => ctx, authGenRef);

    // Wait until RECONCILE_FROM_DRIVE is dispatched
    await new Promise((r) => setTimeout(r, 0));
    expect(actions).toEqual(['GET_OAUTH_TOKEN_INTERACTIVE', 'RECONCILE_FROM_DRIVE']);

    // Simulate logout mid-flight
    authGenRef.current++;
    resolveReconcile({ success: true, imported: 0, projectsCreated: 0 });
    await loginPromise;

    expect(actions).toEqual(['GET_OAUTH_TOKEN_INTERACTIVE', 'RECONCILE_FROM_DRIVE']);

    // Now test fresh ctxRef usage when user stays signed in and switches workspace during reconcile
    actions.length = 0;
    const first = makeDriveCtx({ activeProjectId: 'proj-a' });
    const second = makeDriveCtx({ activeProjectId: 'proj-b' });
    let active = first.ctx;

    const p2 = runDriveLogin(() => active, authGenRef);
    await new Promise((r) => setTimeout(r, 0));
    active = second.ctx;
    resolveReconcile({ success: true, imported: 1, projectsCreated: 0 });
    await p2;

    expect(actions).toEqual(['GET_OAUTH_TOKEN_INTERACTIVE', 'RECONCILE_FROM_DRIVE', 'SYNC_TO_DRIVE']);
    expect(second.loadDocuments).toHaveBeenCalledWith('proj-b');
  });
});

describe('executeDriveImport / showImportResultToast failure reporting (FILE-63-FILE-63-5 & XC-08-XC-08-08)', () => {
  it('shows error toast when all selected Drive files fail to import (imported === 0, total > 0)', async () => {
    mockRuntimeSendMessage(() => ({ success: true, imported: 0, total: 3, skipped: 0 }));
    const { ctx, toasts, loadDocuments } = makeDriveCtx();
    await executeDriveImport(ctx, ['f1', 'f2', 'f3']);

    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('Failed to import 3 selected file(s) from Drive');
    expect(toasts[0].text).not.toContain('Nothing new to import');
    expect(loadDocuments).not.toHaveBeenCalled();
  });

  it('surfaces res.errors on partial import failure and refreshes documents', async () => {
    mockRuntimeSendMessage(() => ({
      success: true,
      imported: 2,
      total: 3,
      errors: ['notes.md: HTTP 403'],
    }));
    const { ctx, toasts, loadDocuments } = makeDriveCtx();
    await executeDriveImport(ctx, ['f1', 'f2', 'f3']);

    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('Imported 2/3');
    expect(toasts[0].text).toContain('1 failed');
    expect(toasts[0].text).toContain('notes.md: HTTP 403');
    expect(loadDocuments).toHaveBeenCalledWith('proj-1');
  });

  it('shows info toast only when total === 0 and no errors exist', () => {
    const toasts: Array<{ type: string; text: string }> = [];
    const refreshed = showImportResultToast({ success: true, imported: 0, total: 0 }, (type, text) =>
      toasts.push({ type, text })
    );
    expect(refreshed).toBe(false);
    expect(toasts[0]).toEqual({
      type: 'info',
      text: 'Nothing new to import — Drive matches your library.',
    });
  });

  it('does not misreport skipped duplicate-URL files as import failures when errors is empty', () => {
    const partialDupToasts: Array<{ type: string; text: string }> = [];
    const partialRefreshed = showImportResultToast(
      { success: true, imported: 1, total: 2, skipped: 1, errors: [] },
      (type, text) => partialDupToasts.push({ type, text })
    );
    expect(partialRefreshed).toBe(true);
    expect(partialDupToasts).toHaveLength(1);
    expect(partialDupToasts[0].type).toBe('success');
    expect(partialDupToasts[0].text).toContain('Imported 1 document');

    const allDupToasts: Array<{ type: string; text: string }> = [];
    const allDupRefreshed = showImportResultToast(
      { success: true, imported: 0, total: 1, skipped: 1, errors: [] },
      (type, text) => allDupToasts.push({ type, text })
    );
    expect(allDupRefreshed).toBe(false);
    expect(allDupToasts).toEqual([
      { type: 'info', text: 'Nothing new to import — Drive matches your library.' },
    ]);
  });

  it('surfaces res.errors on total import failure even when known files were also skipped', async () => {
    mockRuntimeSendMessage(() => ({
      success: true,
      imported: 0,
      total: 1,
      skipped: 2,
      errors: ['broken.md: Drive API 403'],
    }));
    const { ctx, toasts, loadDocuments } = makeDriveCtx();
    await executeDriveImport(ctx, ['f-known-1', 'f-known-2', 'f-broken']);

    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].text).toContain('Failed to import 1 selected file(s) from Drive');
    expect(toasts[0].text).toContain('broken.md: Drive API 403');
    expect(loadDocuments).not.toHaveBeenCalled();
  });

  it('surfaces reconcile total and partial per-file errors instead of reporting in-sync success', async () => {
    mockRuntimeSendMessage(() => ({
      success: true,
      imported: 0,
      projectsCreated: 0,
      folders: 1,
      errors: ['fail1.md: Drive API 403', 'fail2.md: Drive API 500'],
    }));
    const totalFail = makeDriveCtx();
    const totalOk = await runReconcileFromDrive(totalFail.ctx);
    expect(totalOk).toBe(false);
    expect(totalFail.toasts).toHaveLength(1);
    expect(totalFail.toasts[0].type).toBe('error');
    expect(totalFail.toasts[0].text).toContain('2 errors');
    expect(totalFail.toasts[0].text).toContain('fail1.md: Drive API 403');
    expect(totalFail.toasts[0].text).not.toContain('already in sync');
    expect(totalFail.loadDocuments).not.toHaveBeenCalled();

    mockRuntimeSendMessage(() => ({
      success: true,
      imported: 2,
      projectsCreated: 1,
      folders: 1,
      errors: ['bad.md: Drive API 500'],
    }));
    const partialFail = makeDriveCtx();
    const partialOk = await runReconcileFromDrive(partialFail.ctx);
    expect(partialOk).toBe(true);
    expect(partialFail.toasts).toHaveLength(1);
    expect(partialFail.toasts[0].type).toBe('error');
    expect(partialFail.toasts[0].text).toContain('Restored 2 documents');
    expect(partialFail.toasts[0].text).toContain('1 failed');
    expect(partialFail.toasts[0].text).toContain('bad.md: Drive API 500');
    expect(partialFail.loadDocuments).toHaveBeenCalledWith('proj-1');
  });
});

describe('Drive sync i18n toasts (XC-12-XC-12-03)', () => {
  it('uses toast.syncSuccess and toast.syncFailed translations in Finnish', async () => {
    await i18n.changeLanguage('fi');
    mockRuntimeSendMessage(() => ({ success: true, synced: 2, total: 2, errors: [] }));
    const okRun = makeDriveCtx();
    await runSyncToDrive(okRun.ctx);
    expect(okRun.toasts[0].type).toBe('success');
    expect(okRun.toasts[0].text).toContain('Synkronoitu 2/2 dokumenttia Driveen');

    mockRuntimeSendMessage(() => ({ success: false }));
    const failRun = makeDriveCtx();
    await runSyncToDrive(failRun.ctx);
    expect(failRun.toasts[0]).toEqual({
      type: 'error',
      text: 'Synkronointi epäonnistui — kirjaudu Googleen Asetuksissa',
    });
  });
});
