import { describe, it, expect } from 'vitest';
import {
  runSlidingWindow,
  parseRetryAfterMs,
  selectSearchCandidates,
  computeRemainingSourceBudget,
} from '../research-perf';

describe('research-perf primitives', () => {
  it('runSlidingWindow avoids head-of-line blocking (fast items proceed while one item is slow)', async () => {
    // Item 0 takes 120ms, items 1..4 take 5ms each with concurrency=2.
    // Under a fixed batch of 2, items 2..4 would all wait 120ms; under a sliding
    // window, worker #2 drains items 1, 2, 3, 4 while worker #1 is still on item 0.
    const completed: number[] = [];
    const results = await runSlidingWindow(
      [0, 1, 2, 3, 4],
      2,
      async (item) => {
        await new Promise((r) => setTimeout(r, item === 0 ? 120 : 5));
        completed.push(item);
        return item * 10;
      }
    );
    expect(results).toEqual([0, 10, 20, 30, 40]);
    // At least items 1, 2, 3 finish BEFORE slow item 0 completes
    expect(completed.indexOf(0)).toBeGreaterThanOrEqual(3);
  });

  it('runSlidingWindow honors shouldStop to halt launching further items on memory pressure', async () => {
    let stop = false;
    const ran: number[] = [];
    await runSlidingWindow(
      [1, 2, 3, 4, 5, 6],
      1,
      async (item) => {
        ran.push(item);
        if (item === 2) stop = true;
        return item;
      },
      { shouldStop: () => stop }
    );
    expect(ran).toEqual([1, 2]);
  });

  it('parseRetryAfterMs handles numeric seconds, HTTP dates, invalid strings, and cap', () => {
    expect(parseRetryAfterMs('3', 10_000)).toBe(3000);
    expect(parseRetryAfterMs('999', 10_000)).toBe(10_000);
    expect(parseRetryAfterMs('0', 10_000)).toBe(0);
    expect(parseRetryAfterMs('not-a-date', 10_000)).toBeNull();
    expect(parseRetryAfterMs(null, 10_000)).toBeNull();
    const soon = new Date(Date.now() + 2500).toUTCString();
    const ms = parseRetryAfterMs(soon, 10_000);
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThanOrEqual(500);
    expect(ms!).toBeLessThanOrEqual(4000);
  });

  it('selectSearchCandidates deduplicates URLs while keeping richest title+snippet', () => {
    const picked = selectSearchCandidates([
      { url: 'https://a.com/1', title: '', snippet: '' },
      { url: 'https://a.com/1', title: 'Alpha Paper', snippet: 'Detailed benchmark results' },
      { url: 'https://b.com/2', title: 'Beta', snippet: 'Overview' },
    ], 10);
    expect(picked).toHaveLength(2);
    expect(picked[0]).toEqual({ url: 'https://a.com/1', title: 'Alpha Paper', snippet: 'Detailed benchmark results' });
    expect(picked[1].url).toBe('https://b.com/2');
  });

  it('computeRemainingSourceBudget enforces run-scoped totalSourcesCap across stages', () => {
    expect(computeRemainingSourceBudget(160, 0, 20)).toBe(20);
    expect(computeRemainingSourceBudget(160, 150, 20)).toBe(10);
    expect(computeRemainingSourceBudget(160, 160, 20)).toBe(0);
    expect(computeRemainingSourceBudget(160, 190, 20)).toBe(0);
  });
});
