import { describe, it, expect } from 'vitest';
import { semaphore } from '../semaphore';

describe('semaphore', () => {
  it('allows up to n concurrent tasks', async () => {
    const sem = semaphore(2);
    let peak = 0;
    let active = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 5));
      active--;
    };
    await Promise.all([sem(task), sem(task), sem(task), sem(task), sem(task)]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('runs all queued tasks in order of submission', async () => {
    const sem = semaphore(1);
    const order: number[] = [];
    const mk = (i: number) => async () => { order.push(i); };
    await Promise.all([sem(mk(1)), sem(mk(2)), sem(mk(3))]);
    expect(order).toEqual([1, 2, 3]);
  });

  it('returns the value produced by the wrapped fn', async () => {
    const sem = semaphore(2);
    const result = await sem(async () => 42);
    expect(result).toBe(42);
  });

  it('releases the slot even if the wrapped fn throws', async () => {
    const sem = semaphore(1);
    await expect(sem(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    // Second call would hang if release didn't happen.
    const ok = await sem(async () => 'ok');
    expect(ok).toBe('ok');
  });

  it('never over-subscribes when a new acquire races in a microtask ahead of a woken waiter', async () => {
    const sem = semaphore(1);
    let active = 0;
    let peak = 0;
    const order: number[] = [];

    let releaseTask1!: () => void;
    const task1Gate = new Promise<void>(r => { releaseTask1 = r; });

    let triggerTask3!: () => void;
    const task3Gate = new Promise<void>(r => { triggerTask3 = r; });

    const run = (id: number, gate?: Promise<void>) => sem(async () => {
      active++;
      peak = Math.max(peak, active);
      order.push(id);
      if (gate) await gate;
      await Promise.resolve();
      active--;
    });

    const p1 = run(1, task1Gate);
    const p2 = run(2); // queued in waiters
    // Schedule task 3 on a microtask that will fire in the same turn as task 1 finishing
    const p3 = task3Gate.then(() => run(3));

    releaseTask1();
    triggerTask3();

    await Promise.all([p1, p2, p3]);
    expect(peak).toBe(1);
    expect(order).toEqual([1, 2, 3]);
  });
});
