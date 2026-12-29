import { describe, expect, it } from 'vitest';
import { computeMaxPriceCents, toCents } from '@procuremate/shared-types';
import { buildOrderRequest } from '../order-request';
import type { ShipTo } from '../provider';

const shipTo: ShipTo = {
  name: 'Nursing AB Receiving',
  line1: '120 Ocean Pkwy',
  line2: null,
  city: 'Brooklyn',
  state: 'NY',
  postalCode: '11218',
  phone: '7185551234',
};

describe('cart totals', () => {
  // Both pack prices scale to an exact half-cent. Summing the floats and
  // rounding once — what the drawer used to send — gave 4999, a cent under the
  // per-line sum the order route computes, and the route refused the mismatch.
  it('the drawer total equals the total the order route recomputes per line', () => {
    const cart = [
      { packPrice: 4.998, qty: 3 },
      { packPrice: 34.995, qty: 1 },
    ];
    const approved = computeMaxPriceCents(
      cart.map((l) => ({ unitPriceCents: toCents(l.packPrice), quantity: l.qty })),
      0,
    );
    const built = buildOrderRequest({
      shipTo,
      lines: cart.map((l, i) => ({
        recommendationId: null,
        inventoryItemId: `item-${i}`,
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
        quantity: l.qty,
        unitPriceDollars: l.packPrice,
      })),
      idempotencyKey: 'agree',
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(computeMaxPriceCents(built.request.lines, 0)).toBe(approved);
    expect(approved).toBe(5000);
  });
});
