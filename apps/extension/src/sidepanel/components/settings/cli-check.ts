import { useEffect, useState } from 'react';

const DEFAULT_COMPANION_URL = 'http://localhost:3920/mcp';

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
  if (detected.copilot || detected.gh) found.push('copilot');
  return found;
}

export async function checkClis(localMcpCompanionUrl?: string): Promise<string[]> {
  try {
    const targetUrl = new URL((localMcpCompanionUrl || '').trim() || DEFAULT_COMPANION_URL);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') return [];
    const urlStr = targetUrl.toString();
    const headers = await buildProbeHeaders(urlStr);
    const res = await fetch(urlStr, {
      method: 'POST',
      headers,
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
  }
}

export function useAvailableClis(localMcpCompanionUrl: string): string[] {
  const [availableClis, setAvailableClis] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    checkClis(localMcpCompanionUrl).then((found) => {
      if (active) setAvailableClis(found);
    });
    return () => {
      active = false;
    };
  }, [localMcpCompanionUrl]);

  return availableClis;
}
