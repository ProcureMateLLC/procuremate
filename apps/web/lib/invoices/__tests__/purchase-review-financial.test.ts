import { describe, expect, it } from 'vitest';
import { buildReviewPosting } from '../purchase-review-posting';
import { formatFinancialAmount } from '../purchase-review-financial';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
import type { ReviewContext, ReviewRequest } from '../purchase-review';

const id = '10000000-0000-4000-8000-000000000001';
const originalId = '10000000-0000-4000-8000-000000000002';
function fixture(kind: 'credit_note' | 'statement', amount = '-20.00') {
  const f = reviewFixture();
  const document = structuredClone(f.document);
  document.document_type = kind;
  document.lines = [{ ...document.lines[0]!, quantity: null, unit_price: null, amount }];
  document.amounts = { subtotal: amount, gross: amount, paid_amount: null, balance_due: null };
  document.completeness.declared_line_count = 1;
  const context: ReviewContext = {
    ...f,
    moreProducts: false,
    draft: {
      id,
      revision: 1,
      state: 'pending',
      sourcePath: 'org/test/file.pdf',
      sourceHash: 'a'.repeat(64),
      original: document,
      document,
      choices: [],
      checkedSource: false,
      result: null,
      updatedAt: '2026-10-27T00:00:00Z',
    },
  };
  const input: Extract<ReviewRequest, { action: 'confirm' }> = {
    action: 'confirm',
    id,
    requestId: id,
    revision: 1,
    document,
    checkedSource: true,
    distinctPurchase: false,
    linkClaimId: null,
    paymentEvidenceChecked: kind === 'statement',
    choices: [
      {
        lineId: document.lines[0]!.id,
        inventoryItemId: null,
        numerator: '1',
        denominator: '1',
        financialEventId: originalId,
      },
    ],
  };
  const target = {
    id: originalId,
    measureKind: 'verified_purchase' as const,
    amountMinor: '12000',
    currency: 'USD',
    exponent: 2,
    supplier: document.vendor_name!,
    reference: 'ORIGINAL',
    businessDate: '2025-01-01',
    inventoryItemId: f.products[0]!.id,
    itemName: 'Original gloves',
    category: 'meds',
    unit: 'each',
    buyerUserId: null,
    allocations: [] as { targetEventId: string; amountMinor: string }[],
  };
  return { context, input, target };
}
describe('native financial review', () => {
  it('records checked cancellation amounts only against their exact original commitment', () => {
    const { context, input, target } = fixture('credit_note');
    input.document.document_type = 'unknown';
    input.purpose = 'cancellation';
    const order = { ...target, measureKind: 'order_commitment' as const };
    const result = buildReviewPosting(context, input, [order]);
    if (result.action !== 'post') throw Error('Expected cancellation');
    expect(result.purchase.evidence.documentType).toBe('other');
    expect(result.purchase.facts[0]).toMatchObject({
      measureKind: 'order_commitment',
      originalEventId: originalId,
      money: { amountMinor: '-2000' },
      quantity: null,
      unit: 'each',
      inventoryItemId: target.inventoryItemId,
    });
    expect(result.links).toEqual([]);
    expect(result.purchase.facts[0]?.allocations[0]?.inventoryChangeId).toBeNull();
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/original/i);
    expect(() => buildReviewPosting(context, input, [{ ...order, currency: 'EUR' }])).toThrow(
      /currency/i,
    );
    expect(() => buildReviewPosting(context, { ...input, checkedSource: false }, [order])).toThrow(
      /source/i,
    );
    input.document.amounts = { ...input.document.amounts, gross: '20.00', subtotal: '20.00' };
    input.document.lines[0]!.amount = '20.00';
    expect(() => buildReviewPosting(context, input, [order])).toThrow(/negative/i);
  });
  it.each([
    ['-25', 2, '-0.25'],
    ['-1', 3, '-0.001'],
    ['-2000', 0, '-2000'],
    ['10000000000000000000000000000000000000', 2, '100000000000000000000000000000000000.00'],
  ] as const)(
    'preserves the sign and precision of %s minor units in review',
    (amount, exponent, expected) => {
      expect(formatFinancialAmount(amount, exponent)).toBe(expected);
    },
  );
  it('links a supplier credit to its real original dimensions without cash, quantity or stock', () => {
    const { context, input, target } = fixture('credit_note');
    const c = buildReviewPosting(context, input, [target]);
    if (c.action !== 'post') throw Error('Expected post command');
    expect(c.purchase.facts[0]).toMatchObject({
      measureKind: 'supplier_credit',
      originalEventId: originalId,
      inventoryItemId: target.inventoryItemId,
      quantity: null,
      unit: 'each',
      category: 'meds',
      mapping: null,
      money: { amountMinor: '-2000' },
    });
    expect(c.links).toEqual([]);
  });
  it('requires actual payment evidence and links a partial payment without inventing a purchase', () => {
    const { context, input, target } = fixture('statement', '70.00');
    input.paymentEvidenceChecked = false;
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/payment evidence/i);
    input.paymentEvidenceChecked = true;
    const c = buildReviewPosting(context, input, [target]);
    if (c.action !== 'post') throw Error('Expected post command');
    expect(c.purchase.evidence.documentType).toBe('payment_statement');
    expect(c.purchase.facts[0]).toMatchObject({
      measureKind: 'cash_settlement',
      amountBasis: 'cash',
      originalEventId: null,
      merchandiseMinor: null,
    });
    expect(c.links).toEqual([
      { sourceLineId: '1', targetEventId: originalId, amountMinor: '7000' },
    ]);
  });
  it('keeps a cash refund distinct and reverses only its original payment allocation', () => {
    const { context, input, target } = fixture('statement');
    const payment = {
      ...target,
      measureKind: 'cash_settlement' as const,
      amountMinor: '7000',
      allocations: [{ targetEventId: id, amountMinor: '7000' }],
    };
    const c = buildReviewPosting(context, input, [payment]);
    if (c.action !== 'post') throw Error('Expected post command');
    expect(c.purchase.facts[0]).toMatchObject({
      measureKind: 'cash_refund',
      amountBasis: 'cash',
      originalEventId: originalId,
      quantity: null,
    });
    expect(c.links).toEqual([{ sourceLineId: '1', targetEventId: id, amountMinor: '-2000' }]);
    expect(() =>
      buildReviewPosting(context, input, [
        {
          ...payment,
          allocations: [
            { targetEventId: id, amountMinor: '3500' },
            { targetEventId: originalId, amountMinor: '3500' },
          ],
        },
      ]),
    ).toThrow(/allocation/i);
  });
  it('requires an explicit choice for a partly allocated original payment', () => {
    const { context, input, target } = fixture('statement');
    const payment = {
      ...target,
      measureKind: 'cash_settlement' as const,
      allocations: [{ targetEventId: id, amountMinor: '7000' }],
    };
    expect(() => buildReviewPosting(context, input, [payment])).toThrow(/explicit.*allocation/i);
  });
  it.each([
    [[], '20.00', []],
    [
      [{ targetEventId: id, amount: '12.34' }],
      '7.66',
      [{ sourceLineId: '1', targetEventId: id, amountMinor: '-1234' }],
    ],
    [
      [{ targetEventId: id, amount: '20.00' }],
      '',
      [{ sourceLineId: '1', targetEventId: id, amountMinor: '-2000' }],
    ],
  ])(
    'preserves explicit purchase and unallocated refund portions',
    (allocations, unallocated, links) => {
      const { context, input, target } = fixture('statement');
      input.choices[0]!.refundAllocations = allocations;
      input.choices[0]!.refundUnallocatedAmount = unallocated;
      const result = buildReviewPosting(context, input, [
        {
          ...target,
          measureKind: 'cash_settlement',
          allocations: [{ targetEventId: id, amountMinor: '7000' }],
        },
      ]);
      if (result.action !== 'post') throw Error('Expected refund');
      expect(result.links).toEqual(links);
      expect(result.purchase.facts).toHaveLength(1);
      expect(result.purchase.facts[0]).toMatchObject({
        measureKind: 'cash_refund',
        originalEventId: originalId,
        money: { amountMinor: '-2000' },
        quantity: null,
      });
    },
  );
  it.each(['-1', '50.01', '20.001', 'NaN', '19.99'])(
    'rejects invalid or unreconciled unallocated amount %s',
    (amount) => {
      const { context, input, target } = fixture('statement');
      input.choices[0]!.refundUnallocatedAmount = amount;
      expect(() =>
        buildReviewPosting(context, input, [
          {
            ...target,
            measureKind: 'cash_settlement',
            allocations: [{ targetEventId: id, amountMinor: '7000' }],
          },
        ]),
      ).toThrow();
    },
  );
  it('refunds an unallocated payment without inventing a purchase or reversing an unrelated allocation', () => {
    const { context, input, target } = fixture('statement');
    const payment = {
      ...target,
      measureKind: 'cash_settlement' as const,
      inventoryItemId: null,
      category: null,
      unit: null,
      itemName: 'Unallocated payment',
    };
    const c = buildReviewPosting(context, input, [payment]);
    if (c.action !== 'post') throw Error('Expected post command');
    expect(c.purchase.facts).toHaveLength(1);
    expect(c.purchase.facts[0]).toMatchObject({
      measureKind: 'cash_refund',
      amountBasis: 'cash',
      originalEventId: originalId,
      money: { amountMinor: '-2000' },
      quantity: null,
      inventoryItemId: null,
      category: null,
      unit: null,
      mapping: null,
    });
    expect(c.purchase.facts[0]!.allocations).toEqual([
      {
        evidenceLineId: '1',
        amountMinor: '-2000',
        quantity: null,
        orderLineId: null,
        inventoryChangeId: null,
      },
    ]);
    expect(c.links).toEqual([]);
    expect(() => buildReviewPosting(context, input, [{ ...payment, amountMinor: '1999' }])).toThrow(
      /exceeds/i,
    );
    input.paymentEvidenceChecked = false;
    expect(() => buildReviewPosting(context, input, [payment])).toThrow(/payment evidence/i);
  });
  it('fails closed for missing, incompatible and unconfirmed originals', () => {
    const { context, input, target } = fixture('credit_note');
    expect(() => buildReviewPosting(context, input, [])).toThrow(/original/i);
    expect(() => buildReviewPosting(context, input, [{ ...target, currency: 'EUR' }])).toThrow(
      /currency/i,
    );
    expect(() =>
      buildReviewPosting(context, input, [{ ...target, supplier: 'Different supplier' }]),
    ).toThrow(/supplier/i);
    expect(() =>
      buildReviewPosting(context, input, [{ ...target, measureKind: 'cash_settlement' as const }]),
    ).toThrow(/original/i);
    input.document.amounts.gross = '20.00';
    input.document.amounts.subtotal = '20.00';
    input.document.lines[0]!.amount = '20.00';
    expect(() => buildReviewPosting(context, input, [target])).toThrow(/negative/i);
  });
  it('uses an explicit exact split refund only against allocations of its original payment', () => {
    const { context, input, target } = fixture('statement');
    const other = '10000000-0000-4000-8000-000000000003';
    const payment = {
      ...target,
      measureKind: 'cash_settlement' as const,
      allocations: [
        { targetEventId: id, amountMinor: '7000' },
        { targetEventId: other, amountMinor: '5000' },
      ],
    };
    const split = [
      { targetEventId: id, amount: '12.34' },
      { targetEventId: other, amount: '7.66' },
    ];
    const selected = { ...input, choices: [{ ...input.choices[0]!, refundAllocations: split }] };
    const c = buildReviewPosting(context, selected, [payment]);
    if (c.action !== 'post') throw Error('Expected refund');
    expect(c.links).toEqual([
      { sourceLineId: '1', targetEventId: id, amountMinor: '-1234' },
      { sourceLineId: '1', targetEventId: other, amountMinor: '-766' },
    ]);
    expect(c.purchase.facts[0]!.originalEventId).toBe(originalId);
    expect(() =>
      buildReviewPosting(
        context,
        {
          ...selected,
          choices: [{ ...selected.choices[0]!, refundAllocations: split.slice(0, 1) }],
        },
        [payment],
      ),
    ).toThrow(/full refund/i);
    expect(() =>
      buildReviewPosting(
        context,
        {
          ...selected,
          choices: [{ ...selected.choices[0]!, refundAllocations: [split[0]!, split[0]!] }],
        },
        [payment],
      ),
    ).toThrow(/once/i);
    expect(() =>
      buildReviewPosting(
        context,
        {
          ...selected,
          choices: [
            {
              ...selected.choices[0]!,
              refundAllocations: [{ targetEventId: originalId, amount: '20.00' }],
            },
          ],
        },
        [payment],
      ),
    ).toThrow(/original payment/i);
    expect(() =>
      buildReviewPosting(
        context,
        {
          ...selected,
          choices: [
            {
              ...selected.choices[0]!,
              refundAllocations: [{ targetEventId: id, amount: '-20.00' }],
            },
          ],
        },
        [payment],
      ),
    ).toThrow(/positive/i);
    expect(() =>
      buildReviewPosting(
        context,
        {
          ...selected,
          choices: [
            {
              ...selected.choices[0]!,
              refundAllocations: [{ targetEventId: id, amount: '12.345' }],
            },
          ],
        },
        [payment],
      ),
    ).toThrow(/exactly/i);
  });
});
