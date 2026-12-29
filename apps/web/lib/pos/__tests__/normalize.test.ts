import { describe, expect, it } from 'vitest';
import { buildPosShadowReview } from '../normalize';
import { posSnapshotSchema, type PosObservation, type PosSnapshot } from '../contracts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const line = {
  id: 'line-1',
  catalogItemId: 'sku-1m',
  variantKey: 'black-1m',
  label: 'Cable',
  quantity: '2',
  unit: 'box',
  unsupported: null,
  mapping: {
    catalogItemId: 'sku-1m',
    variantKey: 'black-1m',
    inventoryItemId: id(1),
    productId: id(2),
    roomId: id(3),
    version: 'mapping-1',
    verifiedBy: id(4),
    conversion: {
      fromUnit: 'box',
      toUnit: 'each',
      numerator: '12',
      denominator: '1',
      evidenceId: 'proof-1',
    },
  },
  authority: {
    mode: 'movement_derived',
    productId: id(2),
    roomId: id(3),
    mappingVersion: 'mapping-1',
    anchor: {
      quantity: '100',
      asOf: '2026-10-20T12:00:00Z',
      providerWatermark: 'watermark-1',
      verifiedBy: id(4),
      evidenceId: id(5),
    },
  },
} as const;
function snapshot(patch: Partial<PosSnapshot> = {}): PosSnapshot {
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: 'sale-1',
    kind: 'sale',
    state: 'active',
    revision: { id: 'rev-1', sequence: '1' },
    occurredAt: '2026-10-19T12:00:00Z',
    businessDate: '2026-10-19',
    transformVersion: 'fixture-v1',
    amount: null,
    eligibility: {
      ownAnalytics: true,
      ownPersonalization: false,
      crossOrg: false,
      modelTraining: false,
    },
    lines: [line],
    ...patch,
  });
}
function observation(s = snapshot(), n = 1): PosObservation {
  return {
    id: id(n + 10),
    organizationId: id(20),
    connectionId: id(21),
    provider: 'square',
    sourceReceiptId: id(n + 30),
    ingestedAt: '2026-10-25T12:00:00Z',
    snapshot: s,
  };
}
const review = (...s: PosSnapshot[]) => buildPosShadowReview(s.map((v, n) => observation(v, n)));

describe('POS shadow normalization', () => {
  it('converges duplicate order/payment/webhook evidence and computes cumulative revision deltas', () => {
    const first = snapshot();
    const next = snapshot({
      revision: { id: 'rev-2', sequence: '2' },
      lines: [{ ...line, quantity: '3' }],
    });
    const result = review(next, first, first, next);
    expect(result.revisions).toHaveLength(2);
    expect(result.revisions.map((r) => r.lines[0]?.quantityDelta)).toEqual(['24', '12']);
    expect(result.revisions.every((r) => r.lines.every((l) => l.stockDelta === '0'))).toBe(true);
    expect(
      result.revisions.every((r) => r.lines.every((l) => l.cutover === 'historical_only')),
    ).toBe(true);
    expect(result.demand.map((r) => [r.occurredAt, r.businessDate, r.quantityDelta])).toEqual([
      ['2026-10-19T12:00:00Z', '2026-10-19', '24'],
      ['2026-10-19T12:00:00Z', '2026-10-19', '12'],
    ]);
  });
  it('keeps two exact variants separate and never matches a label', () => {
    const r = review(
      snapshot({ lines: [{ ...line, catalogItemId: 'sku-2m', variantKey: 'black-2m' }] }),
    );
    expect(r.revisions[0]?.lines[0]).toMatchObject({
      status: 'mapping_required',
      quantityDelta: null,
      stockDelta: '0',
    });
    expect(r.demand).toEqual([]);
  });
  it.each([
    { quantity: null },
    { unit: null },
    { mapping: null },
    { quantity: '0.5' },
    { unsupported: 'recipe' as const },
    { unsupported: 'modifier' as const },
    { mapping: { ...line.mapping, conversion: { ...line.mapping.conversion, denominator: '7' } } },
  ])('holds unknown or unsupported units: %j', (patch) => {
    const r = review(snapshot({ lines: [{ ...line, ...patch }] }));
    expect(r.revisions[0]?.lines[0]?.status).toBe('mapping_required');
    expect(r.demand).toEqual([]);
  });
  it('reverses a void in the original demand window without adding stock', () => {
    const r = review(
      snapshot(),
      snapshot({ state: 'voided', revision: { id: 'rev-2', sequence: '2' } }),
    );
    expect(r.demand.map((e) => e.quantityDelta)).toEqual(['24', '-24']);
    expect(r.revisions[1]?.lines[0]?.stockDelta).toBe('0');
  });
  it('removes a deleted sale line using its preceding exact mapping', () => {
    const r = review(snapshot(), snapshot({ lines: [], revision: { id: 'rev-2', sequence: '2' } }));
    expect(r.revisions[1]?.lines[0]?.quantityDelta).toBe('-24');
  });
  it('a financial refund is never a physical return or supplier spend', () => {
    const r = review(
      snapshot({ kind: 'financial_refund', lines: [{ ...line, quantity: null, mapping: null }] }),
    );
    expect(r.revisions[0]?.lines[0]).toMatchObject({
      status: 'observation',
      quantityDelta: '0',
      stockDelta: '0',
    });
    expect(r.demand).toEqual([]);
    expect(r.supplierSpendEffect).toBe('none');
  });
  it('keeps a physical return separate from demand and count reconciliation', () => {
    const r = review(snapshot({ kind: 'physical_return' }));
    expect(r.revisions[0]?.lines[0]?.quantityDelta).toBe('24');
    expect(r.demand).toEqual([]);
  });
  it('preserves an upstream negative count as an anomaly instead of flooring it', () => {
    const r = review(snapshot({ kind: 'maintained_count', lines: [{ ...line, quantity: '-5' }] }));
    expect(r.revisions[0]?.lines[0]).toMatchObject({
      observedQuantity: '-5',
      quantityDelta: null,
      stockDelta: '0',
      status: 'mapping_required',
    });
    expect(r.demand).toEqual([]);
  });
  it('does not invent a zero prior count for the first maintained-count observation', () => {
    const r = review(
      snapshot({ kind: 'maintained_count' }),
      snapshot({
        kind: 'maintained_count',
        revision: { id: 'rev-2', sequence: '2' },
        lines: [{ ...line, quantity: '3' }],
      }),
    );
    expect(r.revisions.map((v) => v.lines[0]?.quantityDelta)).toEqual([null, '12']);
    expect(r.demand).toEqual([]);
  });
  it('does not deduct a sale in upstream-count mode or activate after the anchor', () => {
    const authority = { ...line.authority, mode: 'upstream_count_reconciled' as const };
    const r = review(
      snapshot({ occurredAt: '2026-10-22T12:00:00Z', lines: [{ ...line, authority }] }),
    );
    expect(r.revisions[0]?.lines[0]).toMatchObject({
      cutover: 'count_reconciliation_only',
      stockDelta: '0',
    });
    const movement = review(snapshot({ occurredAt: '2026-10-22T12:00:00Z' }));
    expect(movement.revisions[0]?.lines[0]?.cutover).toBe('awaiting_cutover_protocol');
  });
  it('preserves date-only history without inventing midnight or using ingestion time', () => {
    const r = review(snapshot({ occurredAt: null }));
    expect(r.demand[0]).toMatchObject({ occurredAt: null, businessDate: '2026-10-19' });
    expect(r.revisions[0]?.lines[0]?.cutover).toBe('unknown_cutoff');
  });
  it('does not infer zero or demand when date or rights are unknown/restricted', () => {
    expect(review(snapshot({ occurredAt: null, businessDate: null })).demand).toEqual([]);
    expect(
      review(
        snapshot({
          eligibility: {
            ownAnalytics: false,
            ownPersonalization: false,
            crossOrg: false,
            modelTraining: false,
          },
        }),
      ).demand,
    ).toEqual([]);
  });
  it('quarantines conflicting same revision and unknown ordering, including all dependent deltas', () => {
    const conflict = snapshot({ lines: [{ ...line, quantity: '3' }] });
    const r = review(snapshot(), conflict);
    expect(r.revisions.every((v) => v.status === 'revision_ambiguous')).toBe(true);
    expect(r.demand).toEqual([]);
    expect(review(snapshot({ revision: { id: 'opaque-etag', sequence: null } })).demand).toEqual(
      [],
    );
  });
  it('holds mapping/authority changes rather than reinterpreting the old units', () => {
    const r = review(
      snapshot(),
      snapshot({
        revision: { id: 'rev-2', sequence: '2' },
        lines: [{ ...line, mapping: { ...line.mapping, version: 'mapping-2' } }],
      }),
    );
    expect(r.demand).toEqual([]);
    expect(r.revisions.every((v) => v.status === 'revision_ambiguous')).toBe(true);
  });
  it('does not keep stale derived demand when another revision has unsupported quantity', () => {
    const r = review(
      snapshot(),
      snapshot({ revision: { id: 'rev-2', sequence: '2' }, lines: [{ ...line, quantity: null }] }),
    );
    expect(r.demand).toEqual([]);
    expect(r.revisions.every((v) => v.lines[0]?.quantityDelta === null)).toBe(true);
  });
  it('never combines connections or tenants sharing the same provider object ID', () => {
    const a = observation();
    const r = buildPosShadowReview([a, { ...a, id: id(99), connectionId: id(98) }]);
    expect(r.revisions).toHaveLength(2);
    expect(() => buildPosShadowReview([a, { ...a, organizationId: id(97) }])).toThrow(/scope/i);
  });
});
