import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { describe, expect, it, vi } from 'vitest';
import { markSilentAgentsOffline } from '../agent-retirement-load';

interface Result {
  data: Record<string, unknown>[] | null;
  error: { message: string } | null;
}

/** Each `from` call answers with the next result and records its chain. */
function client(results: Result[]) {
  const calls: unknown[][][] = [];
  const from = vi.fn((table: string) => {
    const result = results[calls.length];
    const call: unknown[][] = [['from', table]];
    calls.push(call);
    const chain: Record<string, unknown> = {};
    for (const method of ['update', 'eq', 'not', 'lt', 'select']) {
      chain[method] = (...args: unknown[]) => {
        call.push([method, ...args]);
        return chain;
      };
    }
    chain.then = (resolve: (value: unknown) => unknown) => resolve(result);
    return chain;
  });
  return { sb: { from } as unknown as SupabaseClient<Database>, calls };
}

const now = new Date('2026-10-23T12:00:00.000Z');
const fifteenMinutesAgo = '2026-10-23T11:45:00.000Z';

describe('markSilentAgentsOffline', () => {
  it('compares status, ownership and the heartbeat in one update', async () => {
    const { sb, calls } = client([{ data: [{ id: 'a' }, { id: 'b' }], error: null }]);
    await expect(markSilentAgentsOffline(sb, now)).resolves.toBe(2);
    expect(calls).toEqual([
      [
        ['from', 'agents'],
        ['update', { status: 'offline' }],
        ['eq', 'status', 'online'],
        ['not', 'organization_id', 'is', null],
        ['lt', 'last_heartbeat_at', fifteenMinutesAgo],
        ['select', 'id'],
      ],
    ]);
  });

  it('names its operation when the update fails', async () => {
    const { sb } = client([{ data: null, error: { message: 'unavailable' } }]);
    await expect(markSilentAgentsOffline(sb, now)).rejects.toThrow(
      'mark silent agents offline: unavailable',
    );
  });
});
