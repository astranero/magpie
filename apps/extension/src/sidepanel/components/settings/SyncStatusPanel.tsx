import React, { useEffect, useState } from 'react';
import { timeAgo } from '../../../lib/format';
import { isExtensionOriginSender } from '../../../lib/sender-guard';

// ─────────────────────────────────────────────
// Drive sync status
// ─────────────────────────────────────────────
// The Drive block had controls (connect, folder, Force Resync) but no state:
// nothing said how much was synced, how much was waiting, or when the last
// sync actually happened. A "Uploading 227/449" toast scrolls past and then
// the user is guessing. This queries SYNC_STATUS and refreshes whenever a
// SYNC_PROGRESS broadcast arrives, so the panel tracks a run live and settles
// on the final counts when it ends.

export interface SyncSnapshot {
  synced: number;
  pending: number;
  total: number;
  lastSyncAt: string | null;
}

interface SyncStatusResponse extends SyncSnapshot {
  success?: boolean;
}

function requestSyncStatus(onResult: (snap: SyncSnapshot) => void): void {
  try {
    chrome.runtime.sendMessage({ action: 'SYNC_STATUS' }, (r: SyncStatusResponse | undefined) => {
      if (chrome.runtime.lastError) return; // worker asleep — ignore
      if (r && r.success !== false) onResult(r);
    });
  } catch {
    /* no runtime — test/preview */
  }
}

export function subscribeSyncProgress(onRefresh: () => void): () => void {
  // A progress broadcast means counts are moving; re-query, debounced so a
  // fast burst of "Uploading i/N" lines does not fan out into N queries.
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onMsg = (
    m: { action?: string } | undefined,
    sender: chrome.runtime.MessageSender,
  ) => {
    if (!isExtensionOriginSender(sender, chrome.runtime?.id || '')) return;
    if (m?.action !== 'SYNC_PROGRESS') return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(onRefresh, 400);
  };
  try {
    chrome.runtime.onMessage.addListener(onMsg);
  } catch {
    /* ignore */
  }
  return () => {
    if (timer) clearTimeout(timer);
    try {
      chrome.runtime.onMessage.removeListener(onMsg);
    } catch {
      /* ignore */
    }
  };
}

function useSyncSnapshot(): SyncSnapshot | null {
  const [snap, setSnap] = useState<SyncSnapshot | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => requestSyncStatus((next) => { if (alive) setSnap(next); });
    load();
    const unsubscribe = subscribeSyncProgress(load);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  return snap;
}

function getSyncBadgeProps(pending: number) {
  if (pending === 0) {
    return {
      textClass: 'text-emerald-700 dark:text-emerald-400',
      dotClass: 'bg-emerald-500',
      label: 'Up to date',
      pendingValueClass: '',
    };
  }
  return {
    textClass: 'text-amber-800 dark:text-highlight',
    dotClass: 'bg-amber-500 animate-pulse motion-reduce:animate-none',
    label: `${pending} pending`,
    pendingValueClass: 'text-amber-800 dark:text-highlight',
  };
}

export const SyncStatusPanel: React.FC = () => {
  const snap = useSyncSnapshot();
  if (!snap) return null;

  const { synced, pending, lastSyncAt } = snap;
  const badge = getSyncBadgeProps(pending);

  return (
    <div className="rounded-lg border border-border bg-muted/20 px-3 py-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">Sync status</span>
        <span className={`inline-flex items-center gap-1 text-[10px] font-medium ${badge.textClass}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`} aria-hidden="true" />
          {badge.label}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-center">
        <div className="rounded-md bg-background/60 py-1.5">
          <div className="text-sm font-bold font-mono tabular-nums">{synced}</div>
          <div className="text-[9px] uppercase tracking-wider text-muted-foreground">Synced</div>
        </div>
        <div className="rounded-md bg-background/60 py-1.5">
          <div className={`text-sm font-bold font-mono tabular-nums ${badge.pendingValueClass}`}>{pending}</div>
          <div className="text-[9px] uppercase tracking-wider text-muted-foreground">Pending</div>
        </div>
      </div>
      <div className="text-[10px] text-muted-foreground text-center">
        {lastSyncAt ? `Last synced ${timeAgo(lastSyncAt)}` : 'Not synced yet'}
      </div>
    </div>
  );
};
