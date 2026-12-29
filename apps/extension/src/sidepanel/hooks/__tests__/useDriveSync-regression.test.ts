import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runForceResync,
  runSyncToDrive,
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

afterEach(() => {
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
