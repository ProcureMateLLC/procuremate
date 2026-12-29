import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { recordPosSource } from '../shadow-store';
const id = '11111111-1111-4111-8111-111111111111';
const source = {
  organizationId: id,
  connectionId: id,
  provider: 'square' as const,
  sourceReceiptId: id,
};
const snapshot = {
  version: 'pos-shadow-v1',
  objectId: 'sale-1',
  kind: 'sale',
  state: 'active',
  revision: { id: '1', sequence: '1' },
  occurredAt: null,
  businessDate: '2026-10-19',
  transformVersion: 'fixture',
  amount: null,
  eligibility: {
    ownAnalytics: true,
    ownPersonalization: false,
    crossOrg: false,
    modelTraining: false,
  },
  lines: [],
};
describe('POS durable source consumer', () => {
  it('requires a bound hint and worker lease without accepting an organization or delta argument', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { version: 'stock-source-v1', observationId: id, effects: [], reviewReason: null },
      error: null,
    });
    const sb = { rpc } as unknown as SupabaseClient<Database>;
    await expect(recordPosSource(sb, source, snapshot, id)).resolves.toEqual({
      observationId: id,
      mode: 'shadow',
      reason: null,
    });
    expect(rpc).toHaveBeenCalledWith('commit_pos_snapshot_v1', {
      p_connection: id,
      p_hint: id,
      p_token: id,
      p_snapshot: snapshot,
    });
    await expect(
      recordPosSource(
        sb,
        source,
        { ...snapshot, organizationId: id, rawPayload: { token: 'synthetic' } },
        id,
      ),
    ).rejects.toThrow();
    await expect(recordPosSource(sb, source, snapshot, '')).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it.each([
    { effects: [{ itemId: id, delta: -2 }], reviewReason: null, mode: 'live' },
    { effects: [], reviewReason: 'count_discrepancy', mode: 'review' },
  ])(
    'reports the real protected transaction result: $mode',
    async ({ effects, reviewReason, mode }) => {
      const rpc = vi.fn().mockResolvedValue({
        data: { version: 'stock-source-v1', observationId: id, effects, reviewReason },
        error: null,
      });
      await expect(
        recordPosSource({ rpc } as unknown as SupabaseClient<Database>, source, snapshot, id),
      ).resolves.toMatchObject({ mode, reason: reviewReason });
    },
  );
  it('propagates persistence failure without claiming receipt or stock', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: 'storage unavailable' } });
    await expect(
      recordPosSource({ rpc } as unknown as SupabaseClient<Database>, source, snapshot, id),
    ).rejects.toMatchObject({ message: 'storage unavailable' });
  });
});
