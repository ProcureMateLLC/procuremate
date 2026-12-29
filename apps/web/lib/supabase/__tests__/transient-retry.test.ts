import { describe, expect, it, vi } from 'vitest';

import {
  isRetryableSupabaseError,
  isSchemaCacheError,
  isTransientUpstreamError,
  withTransientRetry,
  type PostgrestLikeResult,
} from '../transient-retry';

const noSleep = (): Promise<void> => Promise.resolve();

describe('isSchemaCacheError', () => {
  it('matches the PostgREST schema-cache reload codes', () => {
    expect(isSchemaCacheError({ code: 'PGRST200' })).toBe(true);
    expect(isSchemaCacheError({ code: 'PGRST205' })).toBe(true);
  });

  it('matches the schema-cache message when no code is present', () => {
    expect(
      isSchemaCacheError({
        message:
          "Could not find a relationship between 'inventory_items' and 'vendors' in the schema cache",
      }),
    ).toBe(true);
  });

  it('does NOT match a genuine no-row (PGRST116) or unrelated errors', () => {
    expect(isSchemaCacheError({ code: 'PGRST116', message: 'no rows' })).toBe(false);
    expect(isSchemaCacheError({ code: '23505', message: 'duplicate key' })).toBe(false);
    expect(isSchemaCacheError(null)).toBe(false);
    expect(isSchemaCacheError(undefined)).toBe(false);
  });
});

describe('isTransientUpstreamError', () => {
  it('matches the gateway failure that killed the helper-health cron (PM-422)', () => {
    expect(
      isTransientUpstreamError({
        message:
          'upstream connect error or disconnect/reset before headers. retried and the latest ' +
          'reset reason: remote connection failure, transport failure reason: delayed connect ' +
          'error: 111',
      }),
    ).toBe(true);
  });

  it('matches the Node/undici transport faults', () => {
    for (const message of [
      'fetch failed',
      'socket hang up',
      'read ECONNRESET',
      'connect ECONNREFUSED 10.0.0.1:5432',
      'connect ETIMEDOUT',
      'getaddrinfo EAI_AGAIN db.supabase.co',
    ]) {
      expect(isTransientUpstreamError({ message })).toBe(true);
    }
  });

  it('does NOT match real query errors, so genuine failures still surface', () => {
    expect(isTransientUpstreamError({ code: '23505', message: 'duplicate key value' })).toBe(false);
    expect(isTransientUpstreamError({ code: 'PGRST116', message: 'no rows' })).toBe(false);
    expect(
      isTransientUpstreamError({ code: '42501', message: 'permission denied for table agents' }),
    ).toBe(false);
    expect(isTransientUpstreamError({ message: '' })).toBe(false);
    expect(isTransientUpstreamError(null)).toBe(false);
  });
});

describe('isRetryableSupabaseError', () => {
  it('covers both transient classes and nothing else', () => {
    expect(isRetryableSupabaseError({ code: 'PGRST200' })).toBe(true);
    expect(isRetryableSupabaseError({ message: 'upstream connect error' })).toBe(true);
    expect(isRetryableSupabaseError({ code: 'PGRST116', message: 'no rows' })).toBe(false);
  });
});

describe('withTransientRetry', () => {
  const schemaError = { code: 'PGRST200', message: 'in the schema cache' };
  const upstreamError = { message: 'upstream connect error or disconnect/reset before headers' };

  it('does not retry when the first attempt succeeds', async () => {
    const run = vi.fn((): Promise<PostgrestLikeResult<number[]>> =>
      Promise.resolve({ data: [1, 2, 3], error: null }),
    );
    const result = await withTransientRetry(run, { sleep: noSleep });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.data).toEqual([1, 2, 3]);
  });

  it('retries a schema-cache error and returns the eventual success', async () => {
    const run = vi
      .fn<() => Promise<PostgrestLikeResult<number[]>>>()
      .mockResolvedValueOnce({ data: null, error: schemaError })
      .mockResolvedValueOnce({ data: [7], error: null });
    const sleep = vi.fn((): Promise<void> => Promise.resolve());
    const result = await withTransientRetry(run, { delaysMs: [10, 20], sleep });
    expect(run).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result.error).toBeNull();
    expect(result.data).toEqual([7]);
  });

  it('retries a transient upstream failure and returns the eventual success', async () => {
    const run = vi
      .fn<() => Promise<PostgrestLikeResult<number[]>>>()
      .mockResolvedValueOnce({ data: null, error: upstreamError })
      .mockResolvedValueOnce({ data: null, error: upstreamError })
      .mockResolvedValueOnce({ data: [42], error: null });
    const result = await withTransientRetry(run, { delaysMs: [1, 1], sleep: noSleep });
    expect(run).toHaveBeenCalledTimes(3);
    expect(result.error).toBeNull();
    expect(result.data).toEqual([42]);
  });

  it('gives up after exhausting the backoff and returns the last error', async () => {
    const run = vi.fn((): Promise<PostgrestLikeResult<null>> =>
      Promise.resolve({ data: null, error: schemaError }),
    );
    const result = await withTransientRetry(run, { delaysMs: [1, 1], sleep: noSleep });
    // initial attempt + one retry per configured delay
    expect(run).toHaveBeenCalledTimes(3);
    expect(isSchemaCacheError(result.error)).toBe(true);
  });

  it('never retries a non-transient error', async () => {
    const run = vi.fn((): Promise<PostgrestLikeResult<null>> =>
      Promise.resolve({ data: null, error: { code: 'PGRST116', message: 'no rows' } }),
    );
    const result = await withTransientRetry(run, { sleep: noSleep });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.error?.code).toBe('PGRST116');
  });
});
