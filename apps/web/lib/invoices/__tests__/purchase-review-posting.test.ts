import { describe, expect, it } from 'vitest';
import { buildReviewPosting } from '../purchase-review-posting';
import type { ReviewContext, ReviewRequest } from '../purchase-review';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
function fixture() {
  const f = reviewFixture();
  const id = '10000000-0000-4000-8000-000000000001';
  const draft = {
    id,
    revision: 1,
    state: 'pending' as const,
    sourcePath: 'org/test/file.pdf',
    sourceHash: 'a'.repeat(64),
    original: f.document,
    document: f.document,
    choices: [],
    checkedSource: false,
    result: null,
    updatedAt: '2026-10-25T00:00:00Z',
  };
  const context: ReviewContext = { ...f, draft, moreProducts: false };
  const input: Extract<ReviewRequest, { action: 'confirm' }> = {
    action: 'confirm',
    id,
    revision: 1,
    requestId: id,
    document: f.document,
    choices: [{ lineId: '12', inventoryItemId: null, numerator: '1', denominator: '1' }],
    checkedSource: true,
    distinctPurchase: false,
    linkClaimId: null,
  };
  return { context, input };
}
describe('review financial handoff', () => {
  it('records an explicitly reviewed order as a commitment, never a purchase or stock', () => {
    const { context, input } = fixture();
    input.document.document_type = 'unknown';
    const result = buildReviewPosting(context, { ...input, purpose: 'order_confirmation' });
    if (result.action !== 'post') throw Error('wrong action');
    expect(result.purchase.evidence.documentType).toBe('other');
    expect(result.purchase.facts.every((fact) => fact.measureKind === 'order_commitment')).toBe(
      true,
    );
    expect(result.links).toEqual([]);
    expect(
      result.purchase.facts.every((fact) =>
        fact.allocations.every((a) => a.inventoryChangeId === null),
      ),
    ).toBe(true);
  });
  it('never posts a shipment or cancellation notice as a purchase', () => {
    const { context, input } = fixture();
    for (const purpose of ['shipment', 'cancellation'] as const)
      expect(() => buildReviewPosting(context, { ...input, purpose })).toThrow(
        /notice.*reconciliation/i,
      );
  });
  it('allocates an explicitly reviewed invoice line to a recorded order without another purchase or stock effect', () => {
    const { context, input } = fixture();
    const target = {
      id: '10000000-0000-4000-8000-000000000009',
      measureKind: 'order_commitment' as const,
      amountMinor: '15000',
      currency: 'USD',
      exponent: 2,
      supplier: input.document.vendor_name!,
      reference: 'ORDER-1',
      businessDate: '2025-02-27',
      inventoryItemId: null,
      canonicalItemId: null,
      itemName: 'Unallocated order line',
      category: null,
      unit: null,
      buyerUserId: null,
      allocations: [],
    };
    input.choices[0] = { ...input.choices[0]!, financialEventId: target.id, orderAmount: '5.00' };
    const result = buildReviewPosting(context, input, [target]);
    if (result.action !== 'post') throw Error('wrong action');
    expect(result.links).toEqual([
      { sourceLineId: '12', targetEventId: target.id, amountMinor: '500' },
    ]);
    expect(result.purchase.facts).toHaveLength(12);
    expect(result.purchase.facts.every((f) => f.measureKind === 'verified_purchase')).toBe(true);
    input.linkClaimId = target.id;
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/Clear the order match/);
    input.linkClaimId = null;
    expect(() => buildReviewPosting(context, input, [])).toThrow(/recorded order/i);
    expect(() =>
      buildReviewPosting(context, input, [{ ...target, supplier: 'Other supplier' }]),
    ).toThrow(/supplier/i);
    expect(() =>
      buildReviewPosting(context, input, [{ ...target, inventoryItemId: context.products[0]!.id }]),
    ).toThrow(/product/i);
    input.choices[0].orderAmount = '10.01';
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/amount/i);
    input.choices[0].orderAmount = '';
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/amount/i);
  });
  it('posts original gross once with private exact mappings and no payment or receiving links', () => {
    const { context, input } = fixture();
    input.document.amounts.balance_due = '20.00';
    input.document.amounts.paid_amount = '100.00';
    const result = buildReviewPosting(context, input);
    expect(result.action).toBe('post');
    if (result.action !== 'post') throw Error('wrong action');
    expect(result.identity.grossMinor).toBe('12000');
    expect(result.purchase.facts).toHaveLength(12);
    expect(result.purchase.facts[0]!.mapping?.listingId).toBe('SKU-0');
    expect(result.purchase.facts[11]!.inventoryItemId).toBeNull();
    expect(
      result.purchase.facts.every(
        (f) =>
          f.measureKind === 'verified_purchase' &&
          f.allocations.every((a) => a.inventoryChangeId === null),
      ),
    ).toBe(true);
  });
  it('allocates exact document discounts and tax conserving every minor unit', () => {
    const { context, input } = fixture();
    input.document.adjustments = [
      { kind: 'discount', amount: '-1.01' },
      { kind: 'tax', amount: '2.00' },
    ];
    input.document.amounts.gross = '120.99';
    const result = buildReviewPosting(context, input);
    if (result.action !== 'post') throw Error('wrong action');
    expect(result.purchase.facts.reduce((s, f) => s + BigInt(f.money.amountMinor), 0n)).toBe(
      12099n,
    );
  });
  it('never fabricates quantity one, unknown money or a date', () => {
    const { context, input } = fixture();
    input.document.lines[0]!.quantity = null;
    const result = buildReviewPosting(context, input);
    if (result.action !== 'post') throw Error('wrong action');
    expect(result.purchase.facts[0]!.quantity).toBeNull();
    input.document.invoice_date = null;
    expect(() => buildReviewPosting(context, input)).toThrow(/original date/);
  });
  it('requires explicit source checking and unresolved-line decisions', () => {
    const { context, input } = fixture();
    input.checkedSource = false;
    expect(() => buildReviewPosting(context, input)).toThrow(/Check all pages/);
    input.checkedSource = true;
    input.choices = [];
    expect(() => buildReviewPosting(context, input)).toThrow(/unmatched/);
  });
  it('cannot turn a credit or statement into a purchase or payment', () => {
    const { context, input } = fixture();
    input.document.document_type = 'statement';
    expect(() => buildReviewPosting(context, input)).toThrow(/original financial facts/);
  });
});
