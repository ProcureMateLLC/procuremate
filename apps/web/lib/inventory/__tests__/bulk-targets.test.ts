import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SessionContext } from '@/lib/auth/session';

// Only the audit writer is faked — bulkUpdateInventoryMetadata stays real so
// the test exercises the actual p_items serialization the RPC receives.
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { audit } from '@/lib/audit/log';
import { BULK_TARGET_MAX_ROWS, setItemTargets } from '../bulk-targets';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as SessionContext;

/** A Supabase stand-in whose rpc answers with one canned envelope and records the call. */
function sbReturning(data: unknown) {
  const rpc = vi.fn().mockResolvedValue({ data, error: null });
  return { sb: { rpc } as unknown as Parameters<typeof setItemTargets>[0], rpc };
}

beforeEach(() => vi.clearAllMocks());

describe('setItemTargets', () => {
  it('sends every id to the batch RPC carrying the target and nothing else', async () => {
    const { sb, rpc } = sbReturning({ ok: true, results: [{ id: A }, { id: B }] });

    await setItemTargets(sb, session, { itemIds: [A, B], reorderPoint: 12 });

    expect(rpc).toHaveBeenCalledTimes(1);
    const [fn, args] = rpc.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(fn).toBe('bulk_update_inventory_metadata');
    expect(args.p_items).toEqual([
      {
        id: A,
        display_name: null,
        category: null,
        zone_id: null,
        reorder_point: 12,
        unit: null,
        primary_vendor: null,
        brand: null,
        room_id: null,
      },
      expect.objectContaining({ id: B, reorder_point: 12 }),
    ]);
  });

  it('reports the rows the RPC says it wrote, and logs the bulk action', async () => {
    const { sb } = sbReturning({ ok: true, results: [{ id: A }, { id: B }] });

    const outcome = await setItemTargets(sb, session, { itemIds: [A, B], reorderPoint: 4 });

    expect(outcome.ok).toBe(true);
    expect(outcome.updated).toBe(2);
    // The activity log is the only trace a bulk change leaves; losing this entry
    // is how the change disappears from history.
    expect(audit).toHaveBeenCalledWith(session, 'bulk_inventory_action', {
      target_type: 'inventory_items',
      metadata: { action: 'set_reorder_point', count: 2 },
    });
  });

  it('reports a rolled-back batch as a failure, writes no audit row, and forwards the envelope', async () => {
    // bulk_update_inventory_metadata RETURNS this shape — it does not throw — so
    // a caller that ignores `ok` would claim a success for a write that undid itself.
    const rolledBack = {
      ok: false,
      rolledBack: true,
      attempted: 2,
      errors: [{ index: 1, error: 'forbidden: item not found in org or removed' }],
    };
    const { sb } = sbReturning(rolledBack);

    const outcome = await setItemTargets(sb, session, { itemIds: [A, B], reorderPoint: 9 });

    expect(outcome.ok).toBe(false);
    expect(outcome.updated).toBe(0);
    expect(outcome.result).toEqual(rolledBack);
    expect(audit).not.toHaveBeenCalled();
  });

  it('rethrows a capability refusal instead of swallowing it', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    const sb = { rpc } as unknown as Parameters<typeof setItemTargets>[0];

    await expect(setItemTargets(sb, session, { itemIds: [A], reorderPoint: 3 })).rejects.toThrow(
      'forbidden: capability',
    );
    expect(audit).not.toHaveBeenCalled();
  });

  it('passes a null target through untouched — the RPC coalesces it to "leave unchanged"', async () => {
    const { sb, rpc } = sbReturning({ ok: true, results: [{ id: A }] });

    await setItemTargets(sb, session, { itemIds: [A], reorderPoint: null });

    const [, args] = rpc.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(args.p_items[0]).toMatchObject({ reorder_point: null });
  });

  it('caps a request at the number the PATCH route accepts', () => {
    expect(BULK_TARGET_MAX_ROWS).toBe(500);
  });
});
