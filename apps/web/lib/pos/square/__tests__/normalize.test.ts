import { describe, it, expect } from 'vitest';
import {
  normalizeSquareOrder,
  normalizeSquareCount,
  normalizeSquareRefund,
  normalizeSquareReturn,
  squareCountSequence,
  squareLineUnit,
} from '../normalize';
import { buildPosShadowReview } from '../../normalize';
import type { PosSnapshot } from '../../contracts';
import { binding, eligibility, id, mappings, sale } from '../__fixtures__/fixture';
function review(snapshots: PosSnapshot[]) {
  return buildPosShadowReview(
    snapshots.map((snapshot, i) => ({
      organizationId: binding.organizationId,
      connectionId: binding.connectionId,
      provider: 'square' as const,
      sourceReceiptId: id,
      id: String(i),
      ingestedAt: '2026-10-25T12:00:00Z',
      snapshot,
    })),
  );
}
describe('Square documented evidence normalization', () => {
  it('preserves exact money, historic variant/pack mapping and terminal date, deduping delivery', () => {
    const s = normalizeSquareOrder(binding, sale(), mappings, eligibility);
    expect(s.amount).toEqual({ amountMinor: '9007199254740993', currency: 'USD', exponent: 2 });
    expect(s.occurredAt).toBe('2026-10-19T12:00:00Z');
    const r = review([s, s]);
    expect(r.demand.map((d) => d.quantityDelta)).toEqual(['24']);
    expect(r.revisions[0]?.lines[0]?.stockDelta).toBe('0');
  });
  it('holds POS orders without versions and never uses late server creation as demand time', () => {
    const s = normalizeSquareOrder(
      binding,
      { ...sale(), version: null, closed_at: null },
      mappings,
      eligibility,
    );
    expect(s.revision.sequence).toBeNull();
    expect(s.occurredAt).toBeNull();
    expect(review([s]).demand).toEqual([]);
    expect(review([s]).revisions[0]?.status).toBe('revision_ambiguous');
  });
  it('retains unknown currencies and distinguishes zero exponent from cents', () => {
    expect(
      normalizeSquareOrder(
        binding,
        { ...sale(), total_money: { amount: '123', currency: 'JPY' } },
        mappings,
        eligibility,
      ).amount?.exponent,
    ).toBe(0);
    expect(
      normalizeSquareOrder(
        binding,
        { ...sale(), total_money: { amount: '123', currency: 'ZZZ' } },
        mappings,
        eligibility,
      ).amount,
    ).toBeNull();
  });
  it('does not substitute current catalog version, another location, family or ambiguous mapping', () => {
    const original = sale();
    const otherLocation = normalizeSquareOrder(
      { ...binding, locationIds: ['LOCATION1', 'OTHER'] },
      { ...original, location_id: 'OTHER' },
      [],
      eligibility,
    );
    const otherVersion = normalizeSquareOrder(
      binding,
      {
        ...original,
        line_items: original.line_items?.map((line) => ({ ...line, catalog_version: '999' })),
      },
      [],
      eligibility,
    );
    const identity = normalizeSquareOrder(binding, original, [], eligibility).lines[0]!.variantKey;
    expect(identity).toBe('["LOCATION1","CABLE1M","1770000000000"]');
    expect(otherLocation.lines[0]!.variantKey).not.toBe(identity);
    expect(otherVersion.lines[0]!.variantKey).not.toBe(identity);
    for (const map of [
      [{ ...mappings[0]!, catalogVersion: '999' }],
      [{ ...mappings[0]!, locationId: 'OTHER' }],
      [mappings[0]!, mappings[0]!],
    ]) {
      const r = review([normalizeSquareOrder(binding, sale(), map, eligibility)]);
      expect(r.demand).toEqual([]);
      expect(r.revisions[0]?.lines[0]?.status).toBe('mapping_required');
    }
    expect(() =>
      normalizeSquareOrder(binding, { ...sale(), location_id: 'OTHER' }, mappings, eligibility),
    ).toThrow('scope_mismatch');
  });
  it('preserves fractional measurement without inventing a whole-count conversion', () => {
    const line = {
      ...sale().line_items![0]!,
      quantity: '1.25000',
      quantity_unit: { precision: '5', measurement_unit: { weight_unit: 'METRIC_KILOGRAM' } },
    };
    expect(squareLineUnit(line)).toBe('weight_unit:METRIC_KILOGRAM');
    expect(squareLineUnit({ ...line, quantity_unit: null })).toBeNull();
    const s = normalizeSquareOrder(
      binding,
      { ...sale(), line_items: [line] },
      mappings,
      eligibility,
    );
    expect(s.lines[0]?.quantity).toBe('1.25');
    expect(review([s]).demand).toEqual([]);
  });
  it('holds modifiers, gift cards, missing line ids and all non-completed orders', () => {
    for (const item of [
      { ...sale().line_items![0]!, modifiers: [{ uid: 'mod' }] },
      { ...sale().line_items![0]!, item_type: 'GIFT_CARD' },
    ])
      expect(
        review([
          normalizeSquareOrder(binding, { ...sale(), line_items: [item] }, mappings, eligibility),
        ]).demand,
      ).toEqual([]);
    expect(() =>
      normalizeSquareOrder(
        binding,
        { ...sale(), line_items: [{ ...sale().line_items![0]!, uid: null }] },
        mappings,
        eligibility,
      ),
    ).toThrow('unsupported');
    for (const state of ['OPEN', 'DRAFT', 'CANCELED'] as const)
      expect(() =>
        normalizeSquareOrder(binding, { ...sale(), state }, mappings, eligibility),
      ).toThrow('not_completed');
  });
  it('keeps count authority and nanoseconds; never combines count with a second sale stock effect', () => {
    const mapped = { ...mappings[0]!, catalogVersion: null };
    const count = normalizeSquareCount(
      binding,
      {
        catalog_object_id: 'CABLE1M',
        location_id: 'LOCATION1',
        state: 'IN_STOCK',
        quantity: '-1.00000',
        calculated_at: '2026-10-25T12:00:00.000000001Z',
      },
      [mapped],
      eligibility,
    );
    expect(count.lines[0]?.quantity).toBe('-1');
    expect(
      BigInt(squareCountSequence('2026-10-25T12:00:00.000000002Z')!) -
        BigInt(count.revision.sequence!),
    ).toBe(1n);
    const r = review([count, normalizeSquareOrder(binding, sale(), mappings, eligibility)]);
    expect(r.revisions.every((v) => v.lines.every((l) => l.stockDelta === '0'))).toBe(true);
    expect(() =>
      normalizeSquareCount(
        binding,
        { catalog_object_id: 'CABLE1M', location_id: 'LOCATION1', state: 'SOLD' },
        [],
        eligibility,
      ),
    ).toThrow('unsupported');
  });
  it('separates financial refund from explicit restocking, with unknown adjustment revisions held', () => {
    const refund = normalizeSquareRefund(
      binding,
      {
        id: 'REFUND1',
        location_id: 'LOCATION1',
        status: 'COMPLETED',
        amount_money: { amount: '123', currency: 'USD' },
        created_at: '2026-10-25T12:00:00Z',
      },
      eligibility,
    );
    expect(refund.kind).toBe('financial_refund');
    expect(refund.lines).toEqual([]);
    const adjustment = {
      id: 'ADJ1',
      catalog_object_id: 'CABLE1M',
      catalog_object_type: 'ITEM_VARIATION',
      location_id: 'LOCATION1',
      from_state: 'SOLD',
      to_state: 'IN_STOCK',
      quantity: '1',
      occurred_at: '2026-10-20T12:00:00Z',
      created_at: '2026-10-25T12:00:00Z',
    };
    const returned = normalizeSquareReturn(
      binding,
      adjustment,
      [{ ...mappings[0]!, catalogVersion: null }],
      eligibility,
    );
    expect(returned.kind).toBe('physical_return');
    expect(returned.occurredAt).toBe(adjustment.occurred_at);
    expect(returned.revision.sequence).toBeNull();
    expect(review([refund, returned]).demand).toEqual([]);
    expect(() =>
      normalizeSquareReturn(binding, { ...adjustment, from_state: 'NONE' }, [], eligibility),
    ).toThrow('unsupported');
    expect(() =>
      normalizeSquareReturn(
        binding,
        { ...adjustment, to_state: 'RETURNED_BY_CUSTOMER' },
        [],
        eligibility,
      ),
    ).toThrow('unsupported');
  });
  it('P18 rejects conflicting source snapshots and missing later units rather than doubling demand', () => {
    const first = normalizeSquareOrder(binding, sale(), mappings, eligibility);
    // Deliberate source contradiction: Square completed orders are terminal.
    // Same revision with a different quantity must quarantine the whole object.
    const conflict = { ...first, lines: first.lines.map((l) => ({ ...l, quantity: '3' })) };
    expect(review([conflict, first]).demand).toEqual([]);
    expect(
      review([conflict, first]).revisions.every((r) => r.status === 'revision_ambiguous'),
    ).toBe(true);
  });
});
