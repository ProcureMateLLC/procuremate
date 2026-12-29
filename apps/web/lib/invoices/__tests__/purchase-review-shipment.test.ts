import { describe, expect, it } from 'vitest';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
import { reviewDocument, type ReviewContext, type ReviewRequest } from '../purchase-review';
import { buildReviewPosting, validateShipmentReview } from '../purchase-review-posting';
import type { ReviewFinancialTarget } from '../purchase-review-financial';

function fixture() {
  const f = reviewFixture(),
    id = '68000000-0000-4000-8000-000000000001';
  const document = reviewDocument({
    ...f.document,
    document_type: 'unknown',
    invoice_date: null,
    currency: null,
    currency_exponent: null,
    amounts: { subtotal: null, gross: null, paid_amount: null, balance_due: null },
    lines: [
      { ...f.document.lines[0]!, quantity: null, unit: null, unit_price: null, amount: null },
    ],
    completeness: { ...f.document.completeness, declared_line_count: 1 },
  });
  const context: ReviewContext = {
    ...f,
    moreProducts: false,
    draft: {
      id,
      revision: 1,
      state: 'pending',
      sourcePath: 'org/fixture/shipment.pdf',
      sourceHash: 'a'.repeat(64),
      original: document,
      document,
      choices: [],
      checkedSource: false,
      purpose: 'shipment',
      result: null,
      updatedAt: '2026-10-28T00:00:00Z',
    },
  };
  const target: ReviewFinancialTarget = {
    id,
    measureKind: 'order_commitment',
    amountMinor: '15000',
    currency: 'USD',
    exponent: 2,
    supplier: document.vendor_name!,
    reference: 'ORIGINAL-ORDER',
    businessDate: '2025-02-28',
    inventoryItemId: null,
    itemName: null,
    category: null,
    unit: null,
    buyerUserId: null,
    allocations: [],
  };
  const input: Extract<ReviewRequest, { action: 'confirm' }> = {
    action: 'confirm',
    id,
    requestId: id,
    revision: 1,
    document,
    purpose: 'shipment',
    choices: [
      {
        lineId: document.lines[0]!.id,
        inventoryItemId: null,
        numerator: '',
        denominator: '',
        financialEventId: id,
      },
    ],
    checkedSource: true,
    distinctPurchase: false,
    linkClaimId: null,
  };
  return { context, input, target };
}
describe('shipment evidence review', () => {
  it('validates an explicit original order without filling unknown financial, date or quantity fields', () => {
    const { context, input, target } = fixture(),
      before = structuredClone(input);
    expect(() => validateShipmentReview(context, input, [target])).not.toThrow();
    expect(input).toEqual(before);
    expect(input.document.amounts.gross).toBeNull();
    expect(input.document.invoice_date).toBeNull();
    expect(input.document.lines[0]?.quantity).toBeNull();
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/notice.*reconciliation/i);
  });
  it('rejects unchecked, incomplete, missing and incompatible originals and financial instructions', () => {
    const { context, input, target } = fixture();
    expect(() =>
      validateShipmentReview(context, { ...input, checkedSource: false }, [target]),
    ).toThrow(/source/i);
    expect(() => validateShipmentReview(context, input, [])).toThrow(/original order/i);
    expect(() =>
      validateShipmentReview(context, input, [{ ...target, measureKind: 'verified_purchase' }]),
    ).toThrow(/original order/i);
    expect(() =>
      validateShipmentReview(context, input, [{ ...target, supplier: 'Other supplier' }]),
    ).toThrow(/supplier/i);
    expect(() =>
      validateShipmentReview(
        context,
        { ...input, document: { ...input.document, currency: 'EUR' } },
        [target],
      ),
    ).toThrow(/currency/i);
    expect(() =>
      validateShipmentReview(
        context,
        { ...input, choices: [input.choices[0]!, input.choices[0]!] },
        [target],
      ),
    ).toThrow(/line/i);
    expect(() =>
      validateShipmentReview(
        context,
        { ...input, choices: [{ ...input.choices[0]!, orderAmount: '10.00' }] },
        [target],
      ),
    ).toThrow(/financial/i);
    expect(() =>
      validateShipmentReview(
        context,
        {
          ...input,
          document: {
            ...input.document,
            completeness: { ...input.document.completeness, input_truncated: true },
          },
        },
        [target],
      ),
    ).toThrow(/pages/i);
  });
});
