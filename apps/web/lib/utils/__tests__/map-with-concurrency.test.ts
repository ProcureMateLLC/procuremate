import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from '../map-with-concurrency';

describe('mapWithConcurrency', () => {
  it('runs every item with at most `limit` in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(n);
      inFlight -= 1;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });

  it('stops starting items after the first escaped error and rethrows it', async () => {
    const started: number[] = [];
    await expect(
      mapWithConcurrency([1, 2, 3, 4], 1, (n) => {
        started.push(n);
        return n === 2 ? Promise.reject(new Error('quota')) : Promise.resolve();
      }),
    ).rejects.toThrow('quota');
    expect(started).toEqual([1, 2]);
  });

  it('does nothing for an empty list', async () => {
    await expect(mapWithConcurrency([], 4, () => Promise.resolve())).resolves.toBeUndefined();
  });
});
