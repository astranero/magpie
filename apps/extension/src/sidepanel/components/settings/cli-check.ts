import { useEffect, useState } from 'react';

const DEFAULT_COMPANION_URL = 'http://localhost:3920/mcp';
const CLI_PROBE_TIMEOUT_MS = 3000;

export function isLoopbackCompanionUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export async function buildProbeHeaders(targetUrl: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!isLoopbackCompanionUrl(targetUrl)) return headers;
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return headers;
  // Send the shared secret only to loopback companions: against a
  // token-protected local companion an unauthenticated probe 401s, while
  // sending it to a non-loopback URL would leak companionToken.
  const { companionToken: probeToken } = await chrome.storage.local.get(['companionToken']);
  if (typeof probeToken === 'string' && probeToken) {
    headers['Authorization'] = `Bearer ${probeToken}`;
  }
  return headers;
}

export function parseDetectedClis(detected: Record<string, boolean>): string[] {
  const found: string[] = [];
  if (detected.claude) found.push('claude');
  if (detected.agy) found.push('agy');
  if (detected.copilot) found.push('copilot');
  else if (detected.gh) found.push('gh');
  return found;
}

function createProbeSignal(
  externalSignal?: AbortSignal,
  timeoutMs = CLI_PROBE_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('CLI probe timed out')), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export async function checkClis(
  localMcpCompanionUrl?: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const probe = createProbeSignal(signal);
  try {
    if (probe.signal.aborted) return [];
    const targetUrl = new URL((localMcpCompanionUrl || '').trim() || DEFAULT_COMPANION_URL);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') return [];
    const urlStr = targetUrl.toString();
    const headers = await buildProbeHeaders(urlStr);
    if (probe.signal.aborted) return [];
    const res = await fetch(urlStr, {
      method: 'POST',
      headers,
      signal: probe.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: 'detect_clis',
          arguments: {},
        },
      }),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const detected = JSON.parse(data.result?.content?.[0]?.text || '{}') as Record<string, boolean>;
    return parseDetectedClis(detected);
  } catch {
    return [];
  } finally {
    probe.cleanup();
  }
}

export function useAvailableClis(localMcpCompanionUrl: string): string[] {
  const [availableClis, setAvailableClis] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    let controller: AbortController | null = null;

    const runProbe = () => {
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      checkClis(localMcpCompanionUrl, nextController.signal).then((found) => {
        if (active && !nextController.signal.aborted) setAvailableClis(found);
      });
    };

    runProbe();

    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      if (area === 'local' && 'companionToken' in changes) {
        runProbe();
      }
    };

    const storageEvents = typeof chrome !== 'undefined' ? chrome.storage?.onChanged : undefined;
    storageEvents?.addListener(onStorageChanged);

    return () => {
      active = false;
      controller?.abort();
      storageEvents?.removeListener(onStorageChanged);
    };
  }, [localMcpCompanionUrl]);

  return availableClis;
}
