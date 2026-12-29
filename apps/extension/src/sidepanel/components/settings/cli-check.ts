import { useEffect, useState } from 'react';

const DEFAULT_COMPANION_URL = 'http://localhost:3920/mcp';

async function buildProbeHeaders(): Promise<Record<string, string>> {
  // Send the shared secret: against a token-protected companion an
  // unauthenticated probe 401s, availableClis silently empties, and the
  // user concludes the integration is broken.
  const { companionToken: probeToken } = await chrome.storage.local.get(['companionToken']);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (probeToken) headers['Authorization'] = `Bearer ${probeToken}`;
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
    const headers = await buildProbeHeaders();
    const res = await fetch(localMcpCompanionUrl || DEFAULT_COMPANION_URL, {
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
