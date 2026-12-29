import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CopilotPendingAuth } from '../../lib/copilot-auth';

let pendingStore: CopilotPendingAuth | null = null;

const startCopilotDeviceFlowMock = vi.fn();
const pollForAccessTokenMock = vi.fn();
const saveCopilotAuthMock = vi.fn();
const isCopilotConfiguredMock = vi.fn();
const signOutCopilotMock = vi.fn();
const refreshCopilotModelsMock = vi.fn();

vi.mock('../../lib/copilot-auth', () => ({
  startCopilotDeviceFlow: (...a: unknown[]) => startCopilotDeviceFlowMock(...a),
  pollForAccessToken: (...a: unknown[]) => pollForAccessTokenMock(...a),
  saveCopilotAuth: (...a: unknown[]) => saveCopilotAuthMock(...a),
  isCopilotConfigured: (...a: unknown[]) => isCopilotConfiguredMock(...a),
  signOutCopilot: (...a: unknown[]) => signOutCopilotMock(...a),
  setCopilotPending: vi.fn(async (p: CopilotPendingAuth | null) => { pendingStore = p; }),
  getCopilotPending: vi.fn(async () => pendingStore),
  refreshCopilotModels: (...a: unknown[]) => refreshCopilotModelsMock(...a),
}));

import {
  handleCopilotStartDeviceFlow,
  handleCopilotPollToken,
  handleCopilotStatus,
  handleCopilotSignOut,
  handleCopilotFetchModels,
} from '../sw/copilot-handlers';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

describe('copilot-handlers regressions (FILE-47-001)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    pendingStore = null;
    signOutCopilotMock.mockResolvedValue(undefined);
    saveCopilotAuthMock.mockResolvedValue(undefined);
    isCopilotConfiguredMock.mockResolvedValue(false);
    await handleCopilotSignOut();
    vi.clearAllMocks();
  });

  it('prevents a stale poll from saving auth or overwriting newer sign-in state when flow restarts', async () => {
    let resolvePoll1!: (t: string) => void;
    let resolvePoll2!: (t: string) => void;

    startCopilotDeviceFlowMock
      .mockResolvedValueOnce({ device_code: 'dc-1', user_code: 'AAA-111', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 })
      .mockResolvedValueOnce({ device_code: 'dc-2', user_code: 'BBB-222', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 });

    pollForAccessTokenMock
      .mockImplementationOnce(() => new Promise<string>((r) => { resolvePoll1 = r; }))
      .mockImplementationOnce(() => new Promise<string>((r) => { resolvePoll2 = r; }));

    await handleCopilotStartDeviceFlow();
    await handleCopilotStartDeviceFlow();

    expect(pendingStore?.deviceCode).toBe('dc-2');
    expect(pendingStore?.status).toBe('polling');

    // Stale flow #1 resolves late — MUST be ignored!
    resolvePoll1('stale-token-1');
    await flushMicrotasks();

    expect(saveCopilotAuthMock).not.toHaveBeenCalled();
    expect(pendingStore?.deviceCode).toBe('dc-2');
    expect(pendingStore?.status).toBe('polling');

    // Active flow #2 resolves — MUST persist and mark done!
    resolvePoll2('fresh-token-2');
    await flushMicrotasks();

    expect(saveCopilotAuthMock).toHaveBeenCalledTimes(1);
    expect(saveCopilotAuthMock).toHaveBeenCalledWith('fresh-token-2');
    expect(pendingStore?.deviceCode).toBe('dc-2');
    expect(pendingStore?.status).toBe('done');
  });

  it('prevents a stale expired poll error from overwriting newer flow pending state', async () => {
    let rejectPoll1!: (e: Error) => void;

    startCopilotDeviceFlowMock
      .mockResolvedValueOnce({ device_code: 'dc-1', user_code: 'AAA-111', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 })
      .mockResolvedValueOnce({ device_code: 'dc-2', user_code: 'BBB-222', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 });

    pollForAccessTokenMock
      .mockImplementationOnce(() => new Promise<string>((_r, rej) => { rejectPoll1 = rej; }))
      .mockImplementationOnce(() => new Promise<string>(() => {}));

    await handleCopilotStartDeviceFlow();
    await handleCopilotStartDeviceFlow();

    rejectPoll1(new Error('Device code expired'));
    await flushMicrotasks();

    expect(pendingStore?.deviceCode).toBe('dc-2');
    expect(pendingStore?.status).toBe('polling');
    expect(pendingStore?.error).toBeUndefined();
  });

  it('prevents an in-flight poll from saving auth after handleCopilotSignOut', async () => {
    let resolvePoll!: (t: string) => void;
    startCopilotDeviceFlowMock.mockResolvedValueOnce({
      device_code: 'dc-out', user_code: 'OUT-111', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5,
    });
    pollForAccessTokenMock.mockImplementationOnce(() => new Promise<string>((r) => { resolvePoll = r; }));

    await handleCopilotStartDeviceFlow();
    await handleCopilotSignOut();
    expect(pendingStore).toBeNull();

    resolvePoll('token-after-signout');
    await flushMicrotasks();

    expect(saveCopilotAuthMock).not.toHaveBeenCalled();
    expect(pendingStore).toBeNull();
  });

  it('rolls back auth if handleCopilotSignOut occurs while saveCopilotAuth is in flight', async () => {
    let resolveSave!: () => void;
    startCopilotDeviceFlowMock.mockResolvedValueOnce({
      device_code: 'dc-race', user_code: 'RAC-111', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5,
    });
    pollForAccessTokenMock.mockResolvedValueOnce('race-token');
    saveCopilotAuthMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveSave = r; }));

    await handleCopilotStartDeviceFlow();
    await flushMicrotasks();
    expect(saveCopilotAuthMock).toHaveBeenCalledWith('race-token');

    await handleCopilotSignOut();
    expect(signOutCopilotMock).toHaveBeenCalledTimes(1);

    resolveSave();
    await flushMicrotasks();

    expect(signOutCopilotMock).toHaveBeenCalledTimes(2);
    expect(pendingStore).toBeNull();
  });

  it('handles status, poll token states, and model refresh errors cleanly', async () => {
    isCopilotConfiguredMock.mockResolvedValue(true);
    expect(await handleCopilotStatus()).toEqual({ configured: true });

    pendingStore = {
      userCode: 'X', verificationUri: 'https://github.com/login/device', deviceCode: 'dc-x',
      expiresAt: Date.now() + 60_000, status: 'polling',
    };
    expect(await handleCopilotPollToken()).toEqual({ success: true, pending: true });

    pendingStore = { ...pendingStore, status: 'done' };
    expect(await handleCopilotPollToken()).toEqual({ success: true });

    pendingStore = { ...pendingStore, status: 'error', error: 'Access denied' };
    expect(await handleCopilotPollToken()).toEqual({ success: false, error: 'Access denied' });

    refreshCopilotModelsMock.mockResolvedValueOnce({ models: ['gpt-4o'], apiBase: 'https://api.githubcopilot.com/v1' });
    expect(await handleCopilotFetchModels()).toEqual({
      success: true, models: ['gpt-4o'], apiBase: 'https://api.githubcopilot.com/v1',
    });

    refreshCopilotModelsMock.mockRejectedValueOnce(new Error('network down'));
    expect(await handleCopilotFetchModels()).toEqual({ success: false, error: 'network down' });
  });
});
