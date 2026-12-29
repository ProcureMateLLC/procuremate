import { describe, expect, it } from 'vitest';
import type { SpendFact } from '@/lib/reports/spend-metrics';
import { buildBuyAgain, buyAgainReason } from '../buy-again';
import { planReorderBy } from '@/lib/buy-agent/reorder-by';
const now = new Date('2026-10-26T12:00:00Z');
function fact(over: Partial<SpendFact> = {}): SpendFact {
  return {
    id: 'f1',
    claimId: 'p1',
    contributingFactIds: ['f1'],
    measureKind: 'verified_purchase',
    amountMinor: '4000',
    sourceAmountMinor: '4000',
    currency: 'USD',
    exponent: 2,
    sourceAmountBasis: 'gross',
    businessDate: '2026-04-02',
    effectiveDate: '2026-04-02',
    occurredAt: null,
    datePrecision: 'date',
    originalEventId: null,
    productId: 'exact-a',
    inventoryItemId: 'room-a',
    itemName: 'Cable USB-C 2m',
    roomId: 'room-a',
    buildingId: 'building',
    supplier: 'Supply',
    category: null,
    buyerId: null,
    quantity: '4',
    unit: 'each',
    unallocatedMinor: '0',
    unmatchedMinor: '0',
    ...over,
  };
}
const build = (facts: SpendFact[], extra: Partial<Parameters<typeof buildBuyAgain>[0]> = {}) =>
  buildBuyAgain({ facts, preferences: [], now, ...extra });
describe('verified repeat profiles', () => {
  it('keeps exact money/quantity and labels unknown buyers as team', () => {
    const [line] = build([fact()]);
    expect(line).toMatchObject({
      quantity: '4',
      unit: 'each',
      unitPrice: 10,
      scope: 'team',
      timesOrdered: 1,
      intervalDays: null,
      lastPurchase: { currency: 'USD', amountMinor: '4000' },
    });
    expect(buyAgainReason(line!)).toContain('Team verified purchases: 1');
  });
  it('never guesses a price, quantity, product variant or buyer', () => {
    expect(build([fact({ quantity: null, unit: null })])[0]).toMatchObject({
      quantity: null,
      unitPrice: null,
    });
    expect(build([fact({ productId: null })])).toEqual([]);
    expect(build([fact()], { buyerId: 'uploader' })).toEqual([]);
  });
  it('excludes accepted commitments, payments, credits alone, and future purchases', () => {
    expect(
      build([
        fact({ measureKind: 'order_commitment' }),
        fact({ id: 'payment', measureKind: 'cash_settlement' }),
        fact({ id: 'credit', measureKind: 'supplier_credit' }),
        fact({ id: 'future', businessDate: '2027-01-01' }),
      ]),
    ).toEqual([]);
  });
  it('deduplicates room lines of one procurement purchase without claiming a latest allocation price', () => {
    const [line] = build([fact(), fact({ id: 'f2', inventoryItemId: 'room-b', roomId: 'room-b' })]);
    expect(line).toMatchObject({
      timesOrdered: 1,
      quantity: null,
      unitPrice: null,
      lastPurchase: null,
    });
    expect(line?.evidenceIds).toEqual(['f1', 'f2']);
  });
  it('preserves products outside the latest fifty and healthy usual items', () => {
    const old = fact({ businessDate: '2020-01-01' });
    const recent = Array.from({ length: 100 }, (_, i) =>
      fact({
        id: 'recent' + i,
        claimId: 'purchase' + i,
        productId: 'other',
        businessDate: '2026-10-01',
      }),
    );
    expect(build([...recent, old]).map((x) => x.productId)).toContain('exact-a');
  });
  it('counts original purchases once through credits and excludes a full reversal', () => {
    const credit = fact({
      id: 'credit',
      claimId: 'credit-claim',
      measureKind: 'supplier_credit',
      originalEventId: 'f1',
      amountMinor: '-1000',
      sourceAmountMinor: '-1000',
      productId: null,
      inventoryItemId: null,
    });
    expect(build([fact(), credit])[0]).toMatchObject({
      timesOrdered: 1,
      unitPrice: null,
      lastPurchase: null,
    });
    expect(
      build([fact(), { ...credit, amountMinor: '-4000', sourceAmountMinor: '-4000' }]),
    ).toEqual([]);
  });
  it('does not turn incompatible products into substitutes', () => {
    expect(
      build([fact(), fact({ id: 'b', productId: 'exact-b', itemName: 'Cable USB-C 3m' })]),
    ).toHaveLength(2);
  });
  it('uses a recorded interval only with three distinct purchase dates', () => {
    const rows = ['2026-01-01', '2026-01-11', '2026-01-21'].map((date, i) =>
      fact({ id: 'f' + i, claimId: 'p' + i, businessDate: date }),
    );
    expect(build(rows)[0]).toMatchObject({ timesOrdered: 3, intervalDays: 10 });
    expect(build(rows.slice(0, 2))[0]?.intervalDays).toBeNull();
  });
  it('pins outrank popularity and hide overrides pin in every consumer', () => {
    const rows = [
      fact(),
      fact({ id: 'b', productId: 'b', claimId: 'b', businessDate: '2026-10-20' }),
    ];
    expect(
      build(rows, { preferences: [{ productId: 'exact-a', preference: 'pinned' }] })[0]?.productId,
    ).toBe('exact-a');
    expect(
      build(rows, { preferences: [{ productId: 'exact-a', preference: 'hidden' }] }).find(
        (x) => x.productId === 'exact-a',
      ),
    ).toMatchObject({ hidden: true, pinned: false });
  });
  it('has stable ties under every rotation of input, independent of display names', () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      fact({
        id: 'f' + i,
        claimId: 'p' + i,
        productId: 'product-' + i,
        itemName: i % 2 ? 'A' : 'Z',
      }),
    );
    const expected = build(rows);
    for (let i = 0; i < rows.length; i++)
      expect(build([...rows.slice(i), ...rows.slice(0, i)])).toEqual(expected);
  });
  it('does not corrupt other-currency, per-pack, fractional or non-divisible prices on installed phones', () => {
    for (const over of [
      { currency: 'EUR' },
      { unit: 'box' },
      { quantity: '2.5' },
      { amountMinor: '100', quantity: '3' },
    ])
      expect(build([fact(over)])[0]?.unitPrice).toBeNull();
  });
  it('refuses duplicate evidence instead of inflating popularity', () => {
    expect(() => build([fact(), fact()])).toThrow('Duplicate');
  });
  it('qualifies incoming with the existing arrival-aware engine, without suppressing the item', () => {
    const plan = planReorderBy({
      buildingId: 'building',
      buildingName: 'Main',
      productKey: 'exact-a',
      productName: 'Cable',
      consumption: [],
      onHand: 3,
      stockReady: false,
      incoming: [{ id: 'late', expectedQty: 4, status: 'purchased', arrivalAt: null }],
      lead: { scorecard: null, vendorLeadDays: 2, category: null },
      shortfallUnits: 2,
      hasTarget: true,
      packSize: 1,
      asOf: now.toISOString(),
    });
    const [line] = build([fact()], { plans: new Map([['plan', plan]]) });
    expect(line?.qualification).toContain('Verify the count');
    expect(line?.qualification).toContain('without a confirmed arrival time');
  });
});
