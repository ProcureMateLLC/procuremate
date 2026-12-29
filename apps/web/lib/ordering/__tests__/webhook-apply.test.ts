import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const findOrderByProviderId = vi.fn();
const applyProviderState = vi.fn();
vi.mock('../orders-load', () => ({
  findOrderByProviderId: (...a: unknown[]) => findOrderByProviderId(...a),
  applyProviderState: (...a: unknown[]) => applyProviderState(...a),
}));

const getOrder = vi.fn();
vi.mock('../providers', () => ({
  getProvider: () => ({ getOrder: (...a: unknown[]) => getOrder(...a) }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { applyZincEvent } from '../webhook-apply';
import type { ProviderContext } from '../provider';

const ctx: ProviderContext = { apiKey: 'k', externalRef: null };

const ORDER = {
  id: 'order-1',
  organizationId: 'o-1',
  status: 'placing' as const,
  providerOrderId: 'ord_1',
  lines: [{ recommendationId: 'rec-1', inventoryItemId: 'item-1' }],
};

const rpc = vi.fn().mockResolvedValue({ error: null });
const sb = { rpc: (...a: unknown[]) => rpc(...a) } as never;

beforeEach(() => {
  vi.clearAllMocks();
  findOrderByProviderId.mockResolvedValue(ORDER);
  getOrder.mockResolvedValue({ status: 'order_placed', totals: null, tracking: [], error: null });
  rpc.mockResolvedValue({ error: null });
});

afterEach(() => vi.restoreAllMocks());

describe('applyZincEvent', () => {
  const rpcNames = () => rpc.mock.calls.map((c) => c[0] as string);

  it('updates order state for every event', async () => {
    await applyZincEvent(sb, { event: 'order.placed', order_id: 'ord_1' }, ctx);
    expect(applyProviderState).toHaveBeenCalledOnce();
  });

  // Purchase state commits with the order through the database trigger.
  it('does not call a rec RPC on order.placed', async () => {
    await applyZincEvent(sb, { event: 'order.placed', order_id: 'ord_1' }, ctx);
    expect(rpcNames()).toHaveLength(0);
  });

  it('marks the rec in transit when tracking is received', async () => {
    getOrder.mockResolvedValue({
      status: 'order_placed',
      totals: null,
      tracking: [
        {
          lineIndex: 0,
          carrier: 'UPS',
          trackingNumber: '1Z',
          status: null,
          estimatedDelivery: null,
        },
      ],
      error: null,
    });
    await applyZincEvent(sb, { event: 'order.tracking_received', order_id: 'ord_1' }, ctx);
    expect(rpc).toHaveBeenCalledWith('rec_lifecycle_mark_in_transit', {
      p_rec: 'rec-1',
      p_org: 'o-1',
    });
  });

  it('uses lifecycle links created while reconciling an unlinked purchase', async () => {
    findOrderByProviderId.mockResolvedValue({ ...ORDER, lines: [{ recommendationId: null }] });
    const eq = vi
      .fn()
      .mockResolvedValue({ data: [{ recommendation_id: 'recovered-rec' }], error: null });
    const recoveredSb = { rpc, from: () => ({ select: () => ({ eq }) }) } as never;
    await applyZincEvent(recoveredSb, { event: 'order.tracking_received', order_id: 'ord_1' }, ctx);
    expect(eq).toHaveBeenCalledWith('retailer_order_id', 'order-1');
    expect(rpc).toHaveBeenCalledWith('rec_lifecycle_mark_in_transit', {
      p_rec: 'recovered-rec',
      p_org: 'o-1',
    });
  });

  it('reverts the rec on failure and on cancellation', async () => {
    await applyZincEvent(sb, { event: 'order.failed', order_id: 'ord_1' }, ctx);
    expect(rpc).toHaveBeenCalledWith('rec_lifecycle_revert_ordered', {
      p_rec: 'rec-1',
      p_org: 'o-1',
    });
    rpc.mockClear();
    await applyZincEvent(sb, { event: 'order.cancelled', order_id: 'ord_1' }, ctx);
    expect(rpc).toHaveBeenCalledWith('rec_lifecycle_revert_ordered', {
      p_rec: 'rec-1',
      p_org: 'o-1',
    });
  });

  // THE core invariant: delivery is not receipt. Counts move only on the human
  // Receiving check-in, so a delivered event advances NOTHING.
  it('advances no recommendation and touches no inventory on order.delivered', async () => {
    getOrder.mockResolvedValue({
      status: 'order_placed',
      totals: null,
      tracking: [
        {
          lineIndex: 0,
          carrier: 'UPS',
          trackingNumber: '1Z',
          status: 'delivered',
          estimatedDelivery: null,
        },
      ],
      error: null,
    });
    await applyZincEvent(sb, { event: 'order.delivered', order_id: 'ord_1' }, ctx);
    // State is still refreshed (tracking status), but no rec RPC fires.
    expect(applyProviderState).toHaveBeenCalledOnce();
    expect(rpcNames()).toHaveLength(0);
  });

  it('is inert for an order it does not recognise', async () => {
    findOrderByProviderId.mockResolvedValue(null);
    await applyZincEvent(sb, { event: 'order.placed', order_id: 'ghost' }, ctx);
    expect(applyProviderState).not.toHaveBeenCalled();
    expect(rpcNames()).toHaveLength(0);
  });
});
