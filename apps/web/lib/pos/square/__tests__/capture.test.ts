import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { captureSquareObservation } from '../capture';
import { createSquareReader } from '../read';
import {
  binding,
  access,
  sale,
  requestUrl,
  id,
  mappings,
  eligibility,
} from '../__fixtures__/fixture';
describe('Square existing shadow persistence integration', () => {
  it('canonicalizes repeated payment/order notices into identical economic snapshots', async () => {
    const rpc = vi.fn().mockResolvedValue({
        data: { version: 'stock-source-v1', observationId: id, effects: [], reviewReason: null },
        error: null,
      }),
      sb = { rpc } as unknown as SupabaseClient<Database>;
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              requestUrl(input).includes('/payments/')
                ? { payment: { id: 'PAY1', location_id: 'LOCATION1', order_id: 'ORDER1' } }
                : { order: sale() },
            ),
          ),
        ),
      );
    const reader = createSquareReader(binding, { access, fetch: transport });
    await captureSquareObservation(
      sb,
      reader,
      id,
      { kind: 'order', id: 'ORDER1' },
      mappings,
      eligibility,
      id,
    );
    await captureSquareObservation(
      sb,
      reader,
      id,
      { kind: 'payment', id: 'PAY1' },
      mappings,
      eligibility,
      id,
    );
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1]);
    expect(rpc.mock.calls[0]?.[0]).toBe('commit_pos_snapshot_v1');
    expect(transport.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
  });
  it('does not persist a failed, incomplete, canceled or absent-count read', async () => {
    const rpc = vi.fn(),
      sb = { rpc } as unknown as SupabaseClient<Database>;
    for (const payload of [
      { order: { ...sale(), state: 'OPEN' } },
      { order: { ...sale(), state: 'CANCELED' } },
      { errors: [{ code: 'INTERNAL' }] },
    ]) {
      const reader = createSquareReader(binding, {
        access,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload))),
      });
      await expect(
        captureSquareObservation(
          sb,
          reader,
          id,
          { kind: 'order', id: 'ORDER1' },
          mappings,
          eligibility,
          id,
        ),
      ).rejects.toThrow();
    }
    const reader = createSquareReader(binding, {
      access,
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('{}')),
    });
    expect(
      await captureSquareObservation(
        sb,
        reader,
        id,
        { kind: 'count', id: 'CABLE1M', locationId: 'LOCATION1' },
        mappings,
        eligibility,
        id,
      ),
    ).toMatchObject({ observationId: null, reason: 'count_unknown' });
    expect(rpc).not.toHaveBeenCalled();
  });
});
