// ─────────────────────────────────────────────
// GitHub Copilot SSO Device-Flow Message Handlers
// ─────────────────────────────────────────────

import {
  startCopilotDeviceFlow, pollForAccessToken, saveCopilotAuth,
  isCopilotConfigured, signOutCopilot, setCopilotPending,
  getCopilotPending, refreshCopilotModels
} from '../../lib/copilot-auth';

let activePollGeneration = 0;
let activeDeviceCode: string | null = null;

async function isActivePoll(generation: number, deviceCode: string): Promise<boolean> {
  if (generation !== activePollGeneration || activeDeviceCode !== deviceCode) return false;
  const pending = await getCopilotPending();
  return !!pending && pending.deviceCode === deviceCode;
}

// Owns the device-code poll loop so it survives side-panel teardown. Every
// panel mirrors progress through the shared `magpie-copilot-pending` storage
// key rather than holding the promise itself.
async function runCopilotPoll(
  deviceCode: string,
  interval: number,
  expiresIn: number,
  generation: number
): Promise<void> {
  try {
    const token = await pollForAccessToken(deviceCode, interval, expiresIn);
    if (!(await isActivePoll(generation, deviceCode))) return;
    await saveCopilotAuth(token);
    if (generation !== activePollGeneration || activeDeviceCode !== deviceCode) {
      if (activeDeviceCode === null) await signOutCopilot().catch(() => {});
      return;
    }
    const pending = await getCopilotPending();
    if (pending?.deviceCode === deviceCode) {
      await setCopilotPending({ ...pending, status: 'done' });
    }
  } catch (e: any) {
    if (!(await isActivePoll(generation, deviceCode))) return;
    const pending = await getCopilotPending();
    if (pending?.deviceCode === deviceCode) {
      await setCopilotPending({ ...pending, status: 'error', error: e?.message || 'Sign-in failed' });
    }
  }
}

export async function handleCopilotStartDeviceFlow(): Promise<Record<string, unknown>> {
  const generation = ++activePollGeneration;
  activeDeviceCode = null;
  const codes = await startCopilotDeviceFlow();
  if (generation !== activePollGeneration) return codes as any;
  activeDeviceCode = codes.device_code;
  await setCopilotPending({
    userCode: codes.user_code,
    verificationUri: codes.verification_uri,
    deviceCode: codes.device_code,
    expiresAt: Date.now() + codes.expires_in * 1000,
    status: 'polling',
  });
  void runCopilotPoll(codes.device_code, codes.interval, codes.expires_in, generation);
  return codes as any;
}

export async function handleCopilotPollToken(): Promise<Record<string, unknown>> {
  const pending = await getCopilotPending();
  if (pending?.status === 'done') return { success: true };
  if (pending?.status === 'error') return { success: false, error: pending.error };
  return { success: true, pending: true };
}

export async function handleCopilotStatus(): Promise<Record<string, unknown>> {
  return { configured: await isCopilotConfigured() };
}

export async function handleCopilotSignOut(): Promise<Record<string, unknown>> {
  activePollGeneration++;
  activeDeviceCode = null;
  await signOutCopilot();
  await setCopilotPending(null);
  return {};
}

export async function handleCopilotCancelDeviceFlow(): Promise<Record<string, unknown>> {
  activePollGeneration++;
  activeDeviceCode = null;
  await setCopilotPending(null);
  return {};
}

export async function handleCopilotFetchModels(): Promise<Record<string, unknown>> {
  try {
    const { models, apiBase } = await refreshCopilotModels();
    return { success: true, models, apiBase };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Failed to fetch Copilot models' };
  }
}
