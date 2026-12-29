import { describe, expect, it } from 'vitest';
import type { PurchaseFactV1, PurchaseFactAllocationV1 } from '@procuremate/shared-types';
import { reconcilePurchaseFacts } from '../purchase-reconciliation';

const fact = (
  id: string,
  measureKind: PurchaseFactV1['measureKind'],
  amountMinor: string,
  originalEventId: string | null = null,
): PurchaseFactV1 => ({
  id,
  measureKind,
  amountMinor,
  originalEventId,
  currency: 'USD',
  exponent: 2,
  amountBasis: ['cash_settlement', 'cash_refund'].includes(measureKind) ? 'cash' : 'gross',
});
const link = (
  id: string,
  sourceEventId: string,
  targetEventId: string,
  amountMinor: string,
): PurchaseFactAllocationV1 => ({ id, sourceEventId, targetEventId, amountMinor });
describe('separate purchase, payment and commitment facts', () => {
  it('counts one purchase, partial payment and only the residual commitment', () => {
    expect(
      reconcilePurchaseFacts(
        [
          fact('purchase', 'verified_purchase', '10000'),
          fact('order', 'order_commitment', '15000'),
          fact('payment', 'cash_settlement', '7000'),
        ],
        [
          link('order-link', 'purchase', 'order', '10000'),
          link('payment-link', 'payment', 'purchase', '7000'),
        ],
      ),
    ).toMatchObject({
      purchasedMinor: '10000',
      paidMinor: '7000',
      remainingPayableMinor: '3000',
      remainingCommitmentMinor: '5000',
      unallocatedCashMinor: '0',
    });
  });
  it('keeps credits and refunds distinct, without reopening a fulfilled order', () => {
    expect(
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '10000'),
          fact('o', 'order_commitment', '10000'),
          fact('paid', 'cash_settlement', '10000'),
          fact('credit', 'supplier_credit', '-2000', 'p'),
          fact('refund', 'cash_refund', '-2000', 'paid'),
        ],
        [
          link('a', 'p', 'o', '10000'),
          link('b', 'paid', 'p', '10000'),
          link('c', 'refund', 'p', '-2000'),
        ],
      ),
    ).toMatchObject({
      purchasedMinor: '10000',
      creditedMinor: '-2000',
      netPurchasedMinor: '8000',
      paidMinor: '8000',
      remainingPayableMinor: '0',
      remainingCommitmentMinor: '0',
    });
  });
  it('retains exact very large amounts and explicitly unallocated cash', () => {
    expect(
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '900719925474099301'),
          fact('paid', 'cash_settlement', '300'),
        ],
        [],
      ),
    ).toMatchObject({
      purchasedMinor: '900719925474099301',
      paidMinor: '0',
      unallocatedCashMinor: '300',
    });
  });
  it('refuses mixed currencies, missing facts and duplicate allocation IDs', () => {
    expect(() =>
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '100'),
          { ...fact('q', 'verified_purchase', '100'), currency: 'EUR' },
        ],
        [],
      ),
    ).toThrow();
    expect(() =>
      reconcilePurchaseFacts(
        [fact('p', 'verified_purchase', '100')],
        [link('a', 'missing', 'p', '50')],
      ),
    ).toThrow();
    expect(() =>
      reconcilePurchaseFacts(
        [fact('p', 'verified_purchase', '100'), fact('o', 'order_commitment', '100')],
        [link('a', 'p', 'o', '50'), link('a', 'p', 'o', '50')],
      ),
    ).toThrow();
  });
  it('does not sum different purchase bases or accept cyclic amendments', () => {
    expect(() =>
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '100'),
          { ...fact('n', 'verified_purchase', '100'), amountBasis: 'merchandise_net' },
        ],
        [],
      ),
    ).toThrow('basis');
    expect(() =>
      reconcilePurchaseFacts(
        [fact('a', 'verified_purchase', '100', 'b'), fact('b', 'verified_purchase', '100', 'a')],
        [],
      ),
    ).toThrow('Cyclic');
  });
  it('rejects overpayment, invalid signs, reused source money and refunds allocated to another purchase', () => {
    const facts = [
      fact('p', 'verified_purchase', '100'),
      fact('q', 'verified_purchase', '100'),
      fact('paid', 'cash_settlement', '150'),
      fact('refund', 'cash_refund', '-50', 'paid'),
    ];
    expect(() => reconcilePurchaseFacts(facts, [link('a', 'paid', 'p', '150')])).toThrow('target');
    expect(() => reconcilePurchaseFacts(facts, [link('a', 'paid', 'p', '-50')])).toThrow('sign');
    expect(() =>
      reconcilePurchaseFacts(facts, [link('a', 'paid', 'p', '100'), link('b', 'paid', 'q', '100')]),
    ).toThrow('source');
    expect(() =>
      reconcilePurchaseFacts(facts, [
        link('a', 'paid', 'p', '100'),
        link('b', 'refund', 'q', '-50'),
      ]),
    ).toThrow();
  });
  it('uses an explicit order cancellation to reduce remaining commitment', () => {
    expect(
      reconcilePurchaseFacts(
        [
          fact('o', 'order_commitment', '15000'),
          fact('cancel', 'order_commitment', '-5000', 'o'),
          fact('p', 'verified_purchase', '7000'),
        ],
        [link('a', 'p', 'o', '7000')],
      ),
    ).toMatchObject({ committedMinor: '10000', remainingCommitmentMinor: '3000' });
  });
  it('allows a linked cash correction but cannot reverse another purchase order allocation', () => {
    expect(
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '100'),
          fact('paid', 'cash_settlement', '100'),
          fact('correction', 'cash_settlement', '-20', 'paid'),
        ],
        [link('a', 'paid', 'p', '100'), link('b', 'correction', 'p', '-20')],
      ),
    ).toMatchObject({ paidMinor: '80' });
    expect(() =>
      reconcilePurchaseFacts(
        [
          fact('p', 'verified_purchase', '100'),
          fact('q', 'verified_purchase', '100'),
          fact('reverse', 'verified_purchase', '-20', 'p'),
          fact('o', 'order_commitment', '100'),
        ],
        [link('a', 'q', 'o', '100'), link('b', 'reverse', 'o', '-20')],
      ),
    ).toThrow('original purchase');
  });
});
