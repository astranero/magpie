import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryCrumbGate } from '../main-mem-monitor';

vi.mock('../App.tsx', () => ({ default: () => null }));
vi.mock('../../i18n', () => ({}));
vi.mock('../../lib/crash-log', () => ({
  installCrashHandlers: vi.fn(),
  crumb: vi.fn(),
}));

const { handleSidepanelRuntimeMessage } = await import('../main');

describe('sidepanel memory breadcrumb gate (FILE-20-FILE-20-4)', () => {
  it('stays silent on idle polls so crashLastOp and crashLog ring buffer are not overwritten', () => {
    const gate = createMemoryCrumbGate();

    // Baseline sample + 500 idle polls within +/- 15 MB -> ZERO crumbs emitted
    expect(gate({ heapMB: 40, limMB: 2048 })).toBe(false);
    for (let i = 0; i < 500; i++) {
      const jitter = (i % 15) - 7;
      expect(gate({ heapMB: 40 + jitter, limMB: 2048 })).toBe(false);
    }
  });

  it('emits only when heap changes materially (>= 32 MB) from baseline or last logged sample', () => {
    const gate = createMemoryCrumbGate();

    expect(gate({ heapMB: 40, limMB: 2048 })).toBe(false); // baseline = 40
    expect(gate({ heapMB: 71, limMB: 2048 })).toBe(false); // +31 MB -> below threshold
    expect(gate({ heapMB: 72, limMB: 2048 })).toBe(true);  // +32 MB -> emit, ref = 72
    expect(gate({ heapMB: 72, limMB: 2048 })).toBe(false); // flat -> silent
    expect(gate({ heapMB: 95, limMB: 2048 })).toBe(false); // +23 MB -> silent
    expect(gate({ heapMB: 105, limMB: 2048 })).toBe(true); // +33 MB -> emit, ref = 105
    // Major GC drop (>= 32 MB down) also logs
    expect(gate({ heapMB: 70, limMB: 2048 })).toBe(true);  // -35 MB -> emit, ref = 70
  });

  it('emits immediately on crossing high-water threshold (>= 75% limit) and on 16 MB high-water steps without flat spam', () => {
    const gate = createMemoryCrumbGate();

    expect(gate({ heapMB: 1500, limMB: 2048 })).toBe(false); // 73.2% baseline
    // Crossing 75% (1536 MB) emits immediately even though delta is only +20 MB? Wait: 1500 -> 1540 is +40;
    // test with ref closer to boundary:
    const gate2 = createMemoryCrumbGate();
    expect(gate2({ heapMB: 1525, limMB: 2048 })).toBe(false); // 74.5% baseline
    expect(gate2({ heapMB: 1540, limMB: 2048 })).toBe(true);  // +15 MB, crossed 75% high-water -> emit!
    expect(gate2({ heapMB: 1545, limMB: 2048 })).toBe(false); // flat above high-water -> no 5s spam
    expect(gate2({ heapMB: 1556, limMB: 2048 })).toBe(true);  // +16 MB in high-water -> emit!
  });

  it('emits immediately if initial sample is already above high-water threshold', () => {
    const gate = createMemoryCrumbGate();
    expect(gate({ heapMB: 1600, limMB: 2048 })).toBe(true);
    expect(gate({ heapMB: 1604, limMB: 2048 })).toBe(false);
  });

  it('main.tsx gates memory breadcrumbs through createMemoryCrumbGate instead of unconditionally logging every 5s', () => {
    const mainPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'main.tsx');
    const src = readFileSync(mainPath, 'utf8');
    expect(src).toContain('createMemoryCrumbGate');
    expect(src).toContain('if (sample && shouldEmitMemCrumb(sample))');
  });
});

describe('sidepanel main.tsx sender guard and tab-scoped health check (XC-01-XC-01-08, FILE-56-04)', () => {
  const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
  const swSender = { id: EXT_ID } as chrome.runtime.MessageSender;
  const contentSender = {
    id: EXT_ID,
    tab: { id: 10 } as chrome.tabs.Tab,
    url: 'https://untrusted.example.com',
  } as chrome.runtime.MessageSender;
  const foreignSender = {
    id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
    url: 'https://evil.example.com',
  } as chrome.runtime.MessageSender;

  it('keeps Wave C1 isExtensionOriginSender guard intact and rejects untrusted senders', () => {
    const sendResponse = vi.fn();
    expect(
      handleSidepanelRuntimeMessage({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 10 }, contentSender, sendResponse, EXT_ID, 10)
    ).toBe(false);
    expect(
      handleSidepanelRuntimeMessage({ action: 'GET_HEAP' }, foreignSender, sendResponse, EXT_ID, 10)
    ).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('replies to SIDEPANEL_HEALTH_CHECK only when tabId matches this panel tab', () => {
    const matchResp = vi.fn();
    expect(
      handleSidepanelRuntimeMessage({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 10 }, swSender, matchResp, EXT_ID, 10)
    ).toBe(true);
    expect(matchResp).toHaveBeenCalledWith({ ok: true, tabId: 10 });

    const otherTabResp = vi.fn();
    expect(
      handleSidepanelRuntimeMessage({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 20 }, swSender, otherTabResp, EXT_ID, 10)
    ).toBe(false);
    expect(otherTabResp).not.toHaveBeenCalled();

    const unknownTabResp = vi.fn();
    expect(
      handleSidepanelRuntimeMessage({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 20 }, swSender, unknownTabResp, EXT_ID, null)
    ).toBe(false);
    expect(unknownTabResp).not.toHaveBeenCalled();

    const unscopedResp = vi.fn();
    expect(
      handleSidepanelRuntimeMessage({ action: 'SIDEPANEL_HEALTH_CHECK' }, swSender, unscopedResp, EXT_ID, 10)
    ).toBe(true);
    expect(unscopedResp).toHaveBeenCalledWith({ ok: true, tabId: 10 });
  });
});
