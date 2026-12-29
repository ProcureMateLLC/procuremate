import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { captureCloverObservation } from '../capture';
import { createCloverReader } from '../read';
import { binding, eligibility, id, mappings, sale, requestUrl } from '../__fixtures__/fixture';

describe('Clover to existing POS shadow sink', () => {
  it('order and payment notifications converge on the same normalized order facts', async () => {
    const f = sale(),
      rpc = vi.fn().mockResolvedValue({
        data: { version: 'stock-source-v1', observationId: id, effects: [], reviewReason: null },
        error: null,
      });
    const transport = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(requestUrl(input));
      return Promise.resolve(
        new Response(
          JSON.stringify(
            url.pathname.endsWith('/PAYMENT1')
              ? { id: 'PAYMENT1', order: { id: 'ORDER1' } }
              : url.pathname.endsWith('/line_items')
                ? { elements: f.lines }
                : f.order,
          ),
        ),
      );
    });
    const reader = createCloverReader(binding, {
      access: () => Promise.resolve({ ...binding, accessToken: 'fixture', status: 'active' }),
      fetch: transport,
    });
    const sb = { rpc } as unknown as SupabaseClient<Database>;
    await captureCloverObservation(
      sb,
      reader,
      id,
      { kind: 'order', id: 'ORDER1' },
      mappings,
      eligibility,
      id,
    );
    await captureCloverObservation(
      sb,
      reader,
      id,
      { kind: 'payment', id: 'PAYMENT1' },
      mappings,
      eligibility,
      id,
    );
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1]);
    expect(rpc.mock.calls[0]?.[0]).toBe('commit_pos_snapshot_v1');
    expect(transport.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
  });
  it('does not post partial observations after a failed or unstable provider read', async () => {
    const rpc = vi.fn(),
      transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }));
    const reader = createCloverReader(binding, {
      access: () => Promise.resolve({ ...binding, accessToken: 'fixture', status: 'active' }),
      fetch: transport,
    });
    await expect(
      captureCloverObservation(
        { rpc } as unknown as SupabaseClient<Database>,
        reader,
        id,
        { kind: 'order', id: 'ORDER1' },
        mappings,
        eligibility,
        id,
      ),
    ).rejects.toThrow('needs_reauth');
    expect(rpc).not.toHaveBeenCalled();
  });
});
