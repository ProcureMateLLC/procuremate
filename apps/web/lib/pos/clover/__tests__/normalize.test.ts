import { describe, it, expect } from 'vitest';
import { normalizeCloverCount, normalizeCloverOrder, normalizeCloverRefund } from '../normalize';
import { binding, eligibility, id, mappings, sale } from '../__fixtures__/fixture';
import { buildPosShadowReview } from '../../normalize';

describe('Clover authoritative shadow normalization', () => {
  it('preserves exact money above JS safe integer and explicit quantity without changing stock', () => {
    const f = sale(),
      snapshot = normalizeCloverOrder(binding, f.order, f.lines, mappings, eligibility);
    expect(snapshot.amount?.amountMinor).toBe('9007199254740993');
    const r = buildPosShadowReview([
      { ...binding, sourceReceiptId: id, id, ingestedAt: '2026-10-25T12:00:00Z', snapshot },
    ]);
    expect(r.demand[0]?.quantityDelta).toBe('24');
    expect(r.stockEffects).toBe(0);
    expect(snapshot.occurredAt).toBe('2026-10-19T12:00:00.000Z');
  });
  it('does not use visual state or unitQty as proof of a complete sale or quantity one', () => {
    const f = sale();
    expect(() =>
      normalizeCloverOrder(
        binding,
        { ...f.order, state: 'closed', paymentState: 'OPEN' },
        f.lines,
        mappings,
        eligibility,
      ),
    ).toThrow('not_completed');
    const line = { ...f.lines[0]!, quantitySold: null };
    expect(
      normalizeCloverOrder(binding, f.order, [line], mappings, eligibility).lines[0]?.quantity,
    ).toBeNull();
  });
  it('holds modifiers, unknown expansion and incompatible variants instead of guessing', () => {
    const f = sale(),
      l = f.lines[0]!;
    expect(
      normalizeCloverOrder(
        binding,
        f.order,
        [{ ...l, modifications: [{ id: 'MOD' }] }],
        mappings,
        eligibility,
      ).lines[0]?.unsupported,
    ).toBe('modifier');
    expect(
      normalizeCloverOrder(
        binding,
        f.order,
        [{ ...l, modifications: undefined }],
        mappings,
        eligibility,
      ).lines[0]?.quantity,
    ).toBeNull();
    expect(
      normalizeCloverOrder(
        binding,
        f.order,
        [{ ...l, item: { id: 'CABLE2M' } }],
        mappings,
        eligibility,
      ).lines[0]?.mapping,
    ).toBeNull();
    expect(
      normalizeCloverOrder(binding, f.order, [l], [...mappings, ...mappings], eligibility).lines[0]
        ?.mapping,
    ).toBeNull();
  });
  it('keeps financial refunds and negative/fractional maintained counts separate', () => {
    expect(
      normalizeCloverRefund({ id: 'VOID', amount: '100', voided: true }, 'USD', eligibility),
    ).toMatchObject({
      kind: 'financial_refund',
      state: 'voided',
      lines: [],
    });
    expect(normalizeCloverRefund({ id: 'REF', amount: '123' }, null, eligibility)).toMatchObject({
      kind: 'financial_refund',
      amount: null,
      lines: [],
    });
    const count = normalizeCloverCount(
      binding,
      { item: { id: 'CABLE1M' }, quantity: '-2.500', modifiedTime: '1792411201000' },
      mappings,
      eligibility,
    );
    expect(count.lines[0]?.quantity).toBe('-2.5');
    expect(count.kind).toBe('maintained_count');
  });
  it('refuses cross-merchant facts and deleted sales without a certified void contract', () => {
    const f = sale();
    expect(() =>
      normalizeCloverOrder(
        binding,
        { ...f.order, merchant: { id: 'OTHER' } },
        f.lines,
        mappings,
        eligibility,
      ),
    ).toThrow('scope_mismatch');
    expect(() =>
      normalizeCloverOrder(
        binding,
        { ...f.order, deletedTimestamp: '1792411202000' },
        f.lines,
        mappings,
        eligibility,
      ),
    ).toThrow('not_completed');
  });
});
