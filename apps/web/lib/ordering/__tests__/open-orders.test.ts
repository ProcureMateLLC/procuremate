import { describe, expect, it } from 'vitest';
import {
  buildOpenOrders,
  type IncomingRecommendation,
  type IncomingOrderLine,
} from '../open-orders';

const rec = (overrides: Partial<IncomingRecommendation> = {}): IncomingRecommendation => ({
  id: 'r1',
  inventory_item_id: 'i1',
  status: 'purchased',
  expected_qty: 20,
  received_qty: null,
  received_at: null,
  cancelled_at: null,
  ...overrides,
});
const line = (overrides: Partial<IncomingOrderLine> = {}): IncomingOrderLine => ({
  id: 'l1',
  retailer_order_id: 'o1',
  recommendation_id: 'r1',
  inventory_item_id: 'i1',
  quantity: 2,
  pack_size: 10,
  estimated_delivery: '2026-10-27',
  orderStatus: 'placed',
  ...overrides,
});

describe('confirmed unreceived incoming evidence', () => {
  it('preserves manual quantities and unknown ETA; never assumes one', () => {
    expect(buildOpenOrders([rec(), rec({ id: 'r2', expected_qty: null })], [])).toMatchObject([
      { id: 'rec:r1', expectedQty: 20, arrivalAt: null },
      { id: 'rec:r2', expectedQty: null, arrivalAt: null },
    ]);
  });
  it('preserves stored date precision and explicit packs', () => {
    expect(buildOpenOrders([rec()], [line()])).toEqual([
      {
        id: 'line:l1',
        inventoryItemId: 'i1',
        status: 'purchased',
        expectedQty: 20,
        arrivalAt: '2026-10-27',
        evidenceIds: ['r1', 'o1', 'l1'],
      },
    ]);
  });
  it.each(['approved', 'received', 'reconciled', 'cancelled'])(
    'excludes %s recommendations',
    (status) => {
      expect(buildOpenOrders([rec({ status })], [line()])).toEqual([]);
    },
  );
  it.each(['pending', 'placing', 'failed', 'cancelled'])(
    'excludes %s provider attempts',
    (orderStatus) => {
      expect(buildOpenOrders([rec()], [line({ orderStatus })])).toEqual([]);
    },
  );
  it.each(['received_at', 'cancelled_at'] as const)(
    'excludes inconsistent lifecycle evidence with %s',
    (field) => {
      expect(buildOpenOrders([rec({ [field]: '2026-10-24T12:00:00Z' })], [line()])).toEqual([]);
    },
  );
  it('subtracts partial receiving without assigning it to a guessed shipment', () => {
    expect(buildOpenOrders([rec({ received_qty: 5 })], [line()])).toMatchObject([
      { expectedQty: 15, arrivalAt: null, qualification: 'partial_receipt' },
    ]);
  });
  it('does not duplicate received stock or preserve a zero remainder', () => {
    expect(buildOpenOrders([rec({ received_qty: 20 })], [line()])).toEqual([]);
  });
  it('splits known quantities by delivery and excludes cancelled portions', () => {
    const lines = [
      line({ quantity: 1 }),
      line({ id: 'l2', quantity: 1, orderStatus: 'cancelled' }),
    ];
    expect(buildOpenOrders([rec()], lines)).toMatchObject([{ id: 'line:l1', expectedQty: 10 }]);
  });
  it('does not count repeated evidence or a failed retry', () => {
    expect(
      buildOpenOrders([rec()], [line(), line(), line({ id: 'failed', orderStatus: 'failed' })]),
    ).toHaveLength(1);
  });
  it.each([
    { pack_size: 0 },
    { pack_size: 1.5 },
    { quantity: NaN },
    { inventory_item_id: 'different' },
    { quantity: 3 },
  ])('holds incompatible line evidence %j', (overrides) => {
    expect(buildOpenOrders([rec()], [line(overrides)])).toMatchObject([
      { expectedQty: null, arrivalAt: null, qualification: 'quantity_conflict' },
    ]);
  });
});
