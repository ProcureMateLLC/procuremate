import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { expect, it, vi } from 'vitest';
import { retireAbandonedPairingAttempts } from '../pairing-retirement-load';

interface Result {
  data: { id: string }[] | null;
  error: { message: string } | null;
}
function client(results: Result[]) {
  const calls: unknown[][][] = [];
  const from = vi.fn((table: string) => {
    const result = results[calls.length];
    const call: unknown[][] = [['from', table]];
    calls.push(call);
    const chain = {
      update: (value: unknown) => {
        call.push(['update', value]);
        return chain;
      },
      eq: (key: string, value: unknown) => {
        call.push(['eq', key, value]);
        return chain;
      },
      is: (key: string, value: unknown) => {
        call.push(['is', key, value]);
        return chain;
      },
      lt: (key: string, value: unknown) => {
        call.push(['lt', key, value]);
        return chain;
      },
      select: (value: string) => {
        call.push(['select', value]);
        return Promise.resolve(result);
      },
    };
    return chain;
  });
  return { sb: { from } as unknown as SupabaseClient<Database>, calls };
}
const now = new Date('2026-10-19T12:00:00Z');
const terminal = {
  status: 'expired',
  token_hash: null,
  pairing_code: null,
  pairing_expires_at: null,
};

it('compares current status, ownership and expiry in both atomic updates and totals their counts', async () => {
  const { sb, calls } = client([
    { data: [{ id: 'a' }, { id: 'b' }], error: null },
    { data: [{ id: 'c' }], error: null },
  ]);
  expect(await retireAbandonedPairingAttempts(sb, now)).toBe(3);
  expect(calls).toEqual([
    [
      ['from', 'agents'],
      ['update', terminal],
      ['eq', 'status', 'unpaired'],
      ['is', 'organization_id', null],
      ['lt', 'pairing_expires_at', '2026-10-18T12:00:00.000Z'],
      ['select', 'id'],
    ],
    [
      ['from', 'agents'],
      ['update', terminal],
      ['eq', 'status', 'unpaired'],
      ['is', 'organization_id', null],
      ['is', 'pairing_expires_at', null],
      ['lt', 'created_at', '2026-10-18T12:00:00.000Z'],
      ['select', 'id'],
    ],
  ]);
});

it('reports zero when neither update retires any rows', async () => {
  const { sb } = client([
    { data: [], error: null },
    { data: null, error: null },
  ]);
  expect(await retireAbandonedPairingAttempts(sb, now)).toBe(0);
});

it.each([0, 1])(
  'wraps a PostgREST error from update %i in a named Error and stops',
  async (index) => {
    const results: Result[] = [
      { data: [], error: null },
      { data: [], error: null },
    ];
    results[index] = { data: null, error: { message: 'connection refused' } };
    const { sb, calls } = client(results);
    await expect(retireAbandonedPairingAttempts(sb, now)).rejects.toThrow(
      new Error('retire abandoned pairings: connection refused'),
    );
    expect(calls).toHaveLength(index + 1);
  },
);
