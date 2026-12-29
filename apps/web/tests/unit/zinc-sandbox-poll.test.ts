import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderOrderState } from '@/lib/ordering/provider';
import { settleSandboxOrder } from '../zinc-contract/sandbox-poll';

const state = (status: ProviderOrderState['status']): ProviderOrderState => ({
  status,
  totals: null,
  tracking: [],
  error: null,
});

describe('sandbox order settlement', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['order_placed', 90_000],
    ['order_failed', 120_000],
  ] as const)(
    'accepts a real %s response within the documented window',
    async (status, readyAt) => {
      const read = vi.fn(async (_id: string) => state(Date.now() >= readyAt ? status : 'pending'));
      const pending = settleSandboxOrder('sandbox-order', read);
      await vi.advanceTimersByTimeAsync(readyAt);
      const result = await pending;
      expect(result.state.status).toBe(status);
      expect(result.elapsedMs).toBe(readyAt);
      expect(read.mock.calls.every(([id]) => id === 'sandbox-order')).toBe(true);
    },
  );

  it('fails a permanently pending order and stops polling at the bounded deadline', async () => {
    const read = vi.fn(async () => state('pending'));
    const pending = expect(settleSandboxOrder('sandbox-order', read)).rejects.toThrow(
      /sandbox-order.*pending.*150.*does not identify the cause/i,
    );
    await vi.advanceTimersByTimeAsync(150_000);
    await pending;
    const callsAtDeadline = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(callsAtDeadline);
  });

  it('returns an unexpected terminal outcome unchanged for the contract assertion', async () => {
    const read = vi.fn(async () => state('cancelled'));
    const result = await settleSandboxOrder('sandbox-order', read);
    expect(result.state.status).toBe('cancelled');
    expect(read).toHaveBeenCalledOnce();
  });

  it('preserves a request failure instead of labelling it a sandbox processing delay', async () => {
    const failure = new Error('request failed');
    await expect(
      settleSandboxOrder('sandbox-order', async () => Promise.reject(failure)),
    ).rejects.toBe(failure);
  });
});
