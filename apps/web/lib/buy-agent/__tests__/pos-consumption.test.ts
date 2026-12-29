import { describe, expect, it } from 'vitest';
import { posSnapshotSchema, type PosObservation } from '@/lib/pos/contracts';
import { fakeSupabase } from '@/tests/helpers/fake-supabase';
import { buildPosConsumption } from '../pos-consumption';
import { loadPosConsumption } from '../pos-consumption-load';
import { selectConsumption } from '../consumption';
import { analyzeConsumption } from '../consumption-coverage';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function observation(sequence = 1, quantity = '2'): PosObservation {
  return {
    id: id(sequence),
    organizationId: id(100),
    connectionId: id(101),
    provider: 'square',
    sourceReceiptId: id(sequence + 200),
    ingestedAt: '2026-10-27T00:00:00Z',
    snapshot: posSnapshotSchema.parse({
      version: 'pos-shadow-v1',
      objectId: 'ORDER1',
      kind: 'sale',
      state: 'active',
      revision: { id: String(sequence), sequence: String(sequence) },
      occurredAt: '2026-09-01T00:00:00Z',
      businessDate: '2026-09-01',
      transformVersion: 'fixture-v1',
      amount: null,
      eligibility: {
        ownAnalytics: true,
        ownPersonalization: false,
        crossOrg: false,
        modelTraining: false,
      },
      lines: [
        {
          id: 'LINE1',
          catalogItemId: 'CABLE',
          variantKey: 'BLACK-1M',
          label: 'Cable',
          quantity,
          unit: 'box',
          unsupported: null,
          authority: null,
          mapping: {
            catalogItemId: 'CABLE',
            variantKey: 'BLACK-1M',
            inventoryItemId: id(10),
            productId: id(11),
            roomId: id(12),
            version: 'mapping-v1',
            verifiedBy: id(13),
            conversion: {
              fromUnit: 'box',
              toUnit: 'each',
              numerator: '12',
              denominator: '1',
              evidenceId: 'mapping-v1',
            },
          },
        },
      ],
    }),
  };
}
function row(o = observation()) {
  return {
    id: o.id,
    organization_id: o.organizationId,
    connection_id: o.connectionId,
    provider: o.provider,
    source_receipt_id: o.sourceReceiptId,
    ingested_at: o.ingestedAt,
    snapshot: o.snapshot,
  };
}

describe('retained POS consumption', () => {
  it('reuses exact conversion and nets duplicate/out-of-order revisions on the original date', () => {
    const one = observation(),
      two = observation(2, '3'),
      three = observation(3, '1');
    const facts = buildPosConsumption([three, one, one, two]);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      quantity_delta: -12,
      source_effective_at: '2026-09-01T00:00:00Z',
      is_historical: true,
    });
    const usage = selectConsumption(facts, new Set(), {
      start: '2026-09-01T00:00:00Z',
      end: '2026-10-28T00:00:00Z',
    });
    expect(analyzeConsumption(usage.get(id(10))!)).toMatchObject({
      observedUnits: 12,
      coveredDays: null,
      unitsPerDay: null,
      status: 'unknown',
      subtypes: { sale: 12 },
    });
    expect(
      selectConsumption(facts, new Set(), {
        start: '2026-10-01T00:00:00Z',
        end: '2026-10-28T00:00:00Z',
      }).size,
    ).toBe(0);
  });
  it('voids and removed lines revise the sale; a financial refund is not a physical return', () => {
    const one = observation(),
      next = observation(2);
    next.snapshot.state = 'voided';
    expect(buildPosConsumption([one, next])).toEqual([]);
    next.snapshot.state = 'active';
    next.snapshot.lines = [];
    expect(buildPosConsumption([one, next])).toEqual([]);
    next.snapshot.kind = 'financial_refund';
    expect(buildPosConsumption([one, next]).map((r) => r.quantity_delta)).toEqual([-24]);
  });
  it('keeps distinct exact products separate and does not infer missing pack units', () => {
    const unknown = observation(2);
    unknown.snapshot.objectId = 'ORDER2';
    unknown.snapshot.lines[0]!.mapping = null;
    expect(buildPosConsumption([observation(), unknown]).map((r) => r.quantity_delta)).toEqual([
      -24,
    ]);
    const variant = observation(3);
    variant.snapshot.objectId = 'ORDER3';
    variant.snapshot.lines[0]!.variantKey = 'BLACK-2M';
    expect(buildPosConsumption([variant])).toEqual([]);
  });
  it('holds restricted predecessors, changed dates/identity and conflicting revision order', () => {
    const one = observation(),
      two = observation(2);
    one.snapshot.eligibility.ownAnalytics = false;
    expect(buildPosConsumption([one, two])).toEqual([]);
    one.snapshot.eligibility.ownAnalytics = true;
    two.snapshot.occurredAt = '2026-08-01T00:00:00Z';
    expect(buildPosConsumption([one, two])).toEqual([]);
    two.snapshot.occurredAt = one.snapshot.occurredAt;
    two.snapshot.lines[0]!.mapping!.version = 'changed';
    expect(buildPosConsumption([one, two])).toEqual([]);
    expect(buildPosConsumption([one, observation(1, '3')])).toEqual([]);
  });
  it('a new count anchor does not rewrite sale identity; unsupported huge units are never rounded', () => {
    const one = observation(),
      two = observation(2, '3');
    two.snapshot.lines[0]!.authority = {
      mode: 'movement_derived',
      productId: id(11),
      roomId: id(12),
      mappingVersion: 'mapping-v1',
      anchor: null,
    };
    expect(buildPosConsumption([one, two]).map((r) => r.quantity_delta)).toEqual([-36]);
    expect(buildPosConsumption([observation(1, '9007199254740992')])).toEqual([]);
  });
  it('does not substitute ingestion time for unknown dates or include future facts in the window', () => {
    const o = observation();
    o.snapshot.occurredAt = null;
    o.snapshot.businessDate = null;
    expect(buildPosConsumption([o])).toEqual([]);
    o.snapshot.occurredAt = '2027-01-01T00:00:00Z';
    expect(
      selectConsumption(buildPosConsumption([o]), new Set(), {
        start: '2026-09-01T00:00:00Z',
        end: '2026-10-28T00:00:00Z',
      }).size,
    ).toBe(0);
  });
});
describe('POS consumption IO', () => {
  it('uses the redacted tenant projection and keeps the whole chain for revision checks', async () => {
    const { sb, queries } = fakeSupabase({
      pos_consumption_evidence_v1: [row(), { ...row(observation(2)), organization_id: id(999) }],
    });
    expect((await loadPosConsumption(sb, id(100))).map((r) => r.quantity_delta)).toEqual([-24]);
    expect(queries[0]?.calls).toContainEqual(['eq', 'organization_id', id(100)]);
    expect(queries[0]?.calls.some(([m]) => m === 'gte' || m === 'in')).toBe(false);
  });
  it('pages past 500 without truncation', async () => {
    const rows = Array.from({ length: 501 }, (_, n) => {
      const o = observation(n + 1);
      o.snapshot.objectId = `ORDER${n}`;
      return row(o);
    });
    const { sb, queries } = fakeSupabase({ pos_consumption_evidence_v1: rows });
    expect(await loadPosConsumption(sb, id(100))).toHaveLength(501);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.calls).toContainEqual(['gt', 'id', id(500)]);
  });
  it('throws for unavailable or malformed evidence instead of reporting zero use', async () => {
    const failed = fakeSupabase(
      { pos_consumption_evidence_v1: [] },
      { failTable: 'pos_consumption_evidence_v1' },
    );
    await expect(loadPosConsumption(failed.sb, id(100))).rejects.toThrow(
      'pos_consumption_evidence_v1 unavailable',
    );
    const malformed = fakeSupabase({ pos_consumption_evidence_v1: [{ ...row(), snapshot: {} }] });
    await expect(loadPosConsumption(malformed.sb, id(100))).rejects.toThrow();
  });
});
