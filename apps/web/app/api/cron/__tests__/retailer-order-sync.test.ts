import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_slug: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));

let orderingOn = true;
vi.mock('@/lib/ordering/config', () => ({
  orderingEnabled: () => orderingOn,
  zincApiKey: () => 'zn_test_key',
  isZincTestMode: () => true,
}));

const loadStaleOrders = vi.fn();
const applyProviderState = vi.fn();
const markOrderPlaced = vi.fn();
const markOrderNotPlaced = vi.fn();
vi.mock('@/lib/ordering/orders-load', () => ({
  loadStaleOrders: (...a: unknown[]) => loadStaleOrders(...a),
  applyProviderState: (...a: unknown[]) => applyProviderState(...a),
  markOrderPlaced: (...a: unknown[]) => markOrderPlaced(...a),
  markOrderNotPlaced: (...a: unknown[]) => markOrderNotPlaced(...a),
}));

const advanceRecsForTarget = vi.fn();
vi.mock('@/lib/ordering/webhook-apply', () => ({
  advanceRecsForTarget: (...a: unknown[]) => advanceRecsForTarget(...a),
}));

const getOrder = vi.fn();
const findByIdempotencyKey = vi.fn();
vi.mock('@/lib/ordering/providers', () => ({
  getProvider: () => ({
    getOrder: (...a: unknown[]) => getOrder(...a),
    findByIdempotencyKey: (...a: unknown[]) => findByIdempotencyKey(...a),
  }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { POST } from '../retailer-order-sync/route';

const ORIG = process.env.CRON_SECRET;

function req(auth?: string) {
  return {
    headers: new Headers(auth ? { authorization: auth } : {}),
  } as never;
}

async function body(res: Response) {
  return (await res.json()) as { ok: boolean; data?: Record<string, unknown> };
}

const order = (over: Record<string, unknown> = {}) => ({
  id: 'order-1',
  organizationId: 'o-1',
  status: 'placing',
  providerOrderId: 'ord_1',
  idempotencyKey: 'key-1',
  updatedAt: '2026-09-23T00:00:00.000Z',
  existenceConfirmed: false,
  lines: [{ recommendationId: 'rec-1', inventoryItemId: 'item-1' }],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  orderingOn = true;
  process.env.CRON_SECRET = 'secret';
  loadStaleOrders.mockResolvedValue([order()]);
  getOrder.mockResolvedValue({ status: 'order_placed', totals: null, tracking: [], error: null });
  advanceRecsForTarget.mockResolvedValue(undefined);
  markOrderNotPlaced.mockResolvedValue(true);
});
afterEach(() => {
  process.env.CRON_SECRET = ORIG;
  vi.restoreAllMocks();
});

describe('POST /api/cron/retailer-order-sync', () => {
  it.each(['pending', 'placing', 'failed'])(
    'recovers a %s order whose provider id was lost',
    async (status) => {
      loadStaleOrders.mockResolvedValue([order({ status, providerOrderId: null })]);
      const state = { status: 'order_placed', totals: null, tracking: [], error: null };
      findByIdempotencyKey.mockResolvedValue({ providerOrderId: 'found-1', state });
      const res = await POST(req('Bearer secret'));
      expect(markOrderPlaced).toHaveBeenCalledWith(
        expect.anything(),
        'order-1',
        {
          providerOrderId: 'found-1',
          status: 'order_placed',
          alreadyExists: true,
        },
        'placed',
      );
      expect(applyProviderState).toHaveBeenCalledWith(
        expect.anything(),
        'order-1',
        'placed',
        state,
      );
      expect((await body(res)).data).toMatchObject({ reconciled: 1, failed: 0 });
    },
  );

  it('marks a stale unanswered send not placed only after an exact lookup finds nothing', async () => {
    loadStaleOrders.mockResolvedValue([order({ providerOrderId: null })]);
    findByIdempotencyKey.mockResolvedValue(null);
    const res = await POST(req('Bearer secret'));
    expect(markOrderNotPlaced).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'order-1', updatedAt: '2026-09-23T00:00:00.000Z' }),
    );
    expect((await body(res)).data).toMatchObject({ reconciled: 1, failed: 0 });
    expect(markOrderPlaced).not.toHaveBeenCalled();
  });

  it('leaves an unanswered send unresolved on lookup failure', async () => {
    loadStaleOrders.mockResolvedValue([order({ providerOrderId: null })]);
    findByIdempotencyKey.mockRejectedValue(new Error('network failure'));
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ reconciled: 0, failed: 1 });
    expect(markOrderNotPlaced).not.toHaveBeenCalled();
    expect(markOrderPlaced).not.toHaveBeenCalled();
  });

  it('never declares a known duplicate absent even when a later lookup finds nothing', async () => {
    loadStaleOrders.mockResolvedValue([order({ providerOrderId: null, existenceConfirmed: true })]);
    findByIdempotencyKey.mockResolvedValue(null);
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ failed: 1 });
    expect(markOrderNotPlaced).not.toHaveBeenCalled();
  });

  it('500s without a CRON_SECRET and 401s on a wrong bearer', async () => {
    delete process.env.CRON_SECRET;
    expect((await POST(req('Bearer secret'))).status).toBe(500);
    process.env.CRON_SECRET = 'secret';
    expect((await POST(req('Bearer wrong'))).status).toBe(401);
  });

  it('skips cleanly when ordering is not configured', async () => {
    orderingOn = false;
    const res = await POST(req('Bearer secret'));
    expect(res.status).toBe(200);
    expect(loadStaleOrders).not.toHaveBeenCalled();
  });

  it('reverts recs for a failed order via the SHARED helper (no re-implemented rule)', async () => {
    getOrder.mockResolvedValue({ status: 'order_failed', totals: null, tracking: [], error: null });
    const res = await POST(req('Bearer secret'));
    expect(res.status).toBe(200);
    expect(advanceRecsForTarget).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'revert',
    );
    expect((await body(res)).data).toMatchObject({ reconciled: 1, failed: 0 });
  });

  it('marks in-transit when tracking appears on a live order', async () => {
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
    await POST(req('Bearer secret'));
    expect(advanceRecsForTarget).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'awaiting_receipt',
    );
  });

  // A swallowed lifecycle error must NOT be counted as reconciled.
  it('counts a reconcile failure separately, never as reconciled', async () => {
    advanceRecsForTarget.mockRejectedValue(new Error('rpc failed'));
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ reconciled: 0, failed: 1 });
  });

  it('does not abort the sweep when one order throws', async () => {
    loadStaleOrders.mockResolvedValue([
      order({ id: 'a' }),
      order({ id: 'b', providerOrderId: 'ord_2' }),
    ]);
    getOrder.mockRejectedValueOnce(new Error('provider down')).mockResolvedValue({
      status: 'order_placed',
      totals: null,
      tracking: [],
      error: null,
    });
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ scanned: 2, reconciled: 1, failed: 1 });
  });
});
