import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPendingSpend, loadPurchasingSummary, loadSpendExplorer } from '../spend-explorer-load';
import { spendScopeFromSearch } from '../spend-scope';
import { spendFactFixture, spendMetricFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
import type { SpendRequest } from '../spend-metrics';
import type { SessionContext } from '@/lib/auth/session';
const mocks = vi.hoisted(() => ({ plan: vi.fn(), cap: vi.fn(), restock: vi.fn() }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: mocks.plan }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.cap }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ restockAccessForSession: mocks.restock }));
const session = { userId: 'u', organizationId: SPEND_ORG, role: 'owner' } as SessionContext;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.plan.mockResolvedValue({ plan: 'pro' });
  mocks.cap.mockResolvedValue(true);
  mocks.restock.mockResolvedValue(true);
});
function client(rows: unknown[] = [], failure = false) {
  const calls: unknown[][] = [];
  const chain = {
    select: (...args: unknown[]) => {
      calls.push(['select', ...args]);
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push(['eq', ...args]);
      return chain;
    },
    in: (...args: unknown[]) => {
      calls.push(['in', ...args]);
      return chain;
    },
    order: () => chain,
    limit: () => chain,
    gt: () => chain,
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: rows, error: failure ? { message: 'down' } : null }).then(resolve),
  };
  const rpc = vi.fn((_fn: string, args: { p_request: SpendRequest }) =>
    Promise.resolve({
      data: spendMetricFixture(args.p_request, [spendFactFixture()]),
      error: null,
    }),
  );
  const from = vi.fn(() => chain);
  return { sb: { from, rpc } as never, from, rpc, calls };
}
describe('scoped explorer IO', () => {
  it('keeps every selected filter on purchase, cash and commitment reads and removes only facets for options', async () => {
    const scope = spendScopeFromSearch({
      period: 'custom',
      start: '2026-09-01',
      end: '2026-09-30',
      supplier: 'Acme',
      buyer: 'team',
      currency: 'USD',
    });
    const c = client();
    const result = await loadSpendExplorer(c.sb, SPEND_ORG, scope, false);
    expect(c.rpc.mock.calls.slice(0, 3).map((call) => call[1].p_request.filters)).toEqual([
      scope.filters,
      scope.filters,
      scope.filters,
    ]);
    expect(c.rpc.mock.calls.slice(0, 3).map((call) => call[1].p_request.dateBasis)).toEqual([
      'purchase_business_date',
      'payment_settlement_at',
      'commitment_at',
    ]);
    expect(result.current.request).toEqual(scope);
    expect(result.pending.status).toBe('restricted');
    expect(c.from).not.toHaveBeenCalled();
  });
  it('groups draft money exactly and qualifies unknown totals without exposing a document body', async () => {
    const c = client([
      { id: '1', gross: '12345678901234567890.12', currency: 'USD', exponent: '2' },
      { id: '2', gross: '1.234', currency: 'KWD', exponent: '3' },
      { id: '3', gross: null, currency: 'USD', exponent: '2' },
    ]);
    expect(await loadPendingSpend(c.sb, SPEND_ORG, 3, true)).toEqual({
      status: 'available',
      count: 3,
      unknown: 1,
      amounts: [
        { currency: 'KWD', exponent: 3, amountMinor: '1234' },
        { currency: 'USD', exponent: 2, amountMinor: '1234567890123456789012' },
      ],
    });
    expect(c.calls).toContainEqual(['eq', 'organization_id', SPEND_ORG]);
    expect(c.calls.find((call) => call[0] === 'select')?.[1]).not.toBe('document');
  });
  it('never turns a restricted, changing or failed pending read into zero', async () => {
    const restricted = client();
    expect((await loadPendingSpend(restricted.sb, SPEND_ORG, 2, false)).status).toBe('restricted');
    expect(restricted.from).not.toHaveBeenCalled();
    expect(await loadPendingSpend(client().sb, SPEND_ORG, 2, true)).toMatchObject({
      status: 'unavailable',
      count: 2,
      amounts: [],
    });
    expect((await loadPendingSpend(client([], true).sb, SPEND_ORG, 2, true)).status).toBe(
      'unavailable',
    );
  });
  it('checks Pro before reading any financial or private data; staff gets public totals only', async () => {
    const c = client();
    mocks.plan.mockResolvedValueOnce({ plan: 'starter' });
    expect(await loadPurchasingSummary(c.sb, session)).toEqual({
      status: 'upgrade',
      canManage: true,
    });
    expect(c.rpc).not.toHaveBeenCalled();
    expect(c.from).not.toHaveBeenCalled();
    expect(await loadPurchasingSummary(c.sb, { ...session, role: 'staff' })).toMatchObject({
      status: 'ready',
      canReview: false,
      pending: { status: 'restricted' },
    });
    expect(mocks.cap).not.toHaveBeenCalled();
    expect(c.from).not.toHaveBeenCalled();
  });
  it('keeps failed summary reads separate from the usable Restock board', async () => {
    const c = client();
    c.rpc.mockResolvedValueOnce({ data: null, error: { code: 'XX000' } } as never);
    expect(await loadPurchasingSummary(c.sb, session)).toEqual({ status: 'unavailable' });
  });
});
