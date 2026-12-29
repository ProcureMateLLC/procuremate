import { describe, expect, it } from 'vitest';
import { buildRestockHealth } from '../restock-health';
import { buildReorderBoard } from '../reorder-board';
import { planReorderBy, reorderByKey, type ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

const record: ProductRoomRecord = {
  productKey: 'cable-1m',
  productName: 'Cable 1 metre',
  itemId: 'item',
  buildingId: 'building',
  roomId: 'room',
  roomName: 'Office',
  onhand: 20,
  recordedOnHand: 20,
  par: 10,
  parExplicit: true,
};
const plan = (r = record): ReorderByPlan =>
  planReorderBy({
    productKey: r.productKey,
    productName: r.productName,
    buildingId: r.buildingId,
    buildingName: null,
    onHand: r.onhand,
    stockReady: !r.stockNeedsVerification,
    asOf: '2026-10-25T12:00:00Z',
    consumption: [],
    incoming: [],
    hasTarget: r.parExplicit,
    shortfallUnits: null,
    packSize: 1,
    lead: { scorecard: null, vendorLeadDays: 5, category: null },
  });
const read = (
  records = [record],
  plans: ReorderByPlan[] | null = records.map(plan),
  inventoryCount = records.length,
) =>
  buildRestockHealth({
    records,
    inventoryCount,
    board: buildReorderBoard(records),
    countHealth: new Map(),
    plans:
      plans === null
        ? null
        : new Map(plans.map((p) => [reorderByKey(p.buildingId, p.productKey), p])),
  });

describe('Restock evidence presentation', () => {
  it('preserves finite counts from the real record reader, which uses recordedOnHand only for explicit null', () => {
    const loadedRecord = { ...record };
    delete loadedRecord.recordedOnHand;
    const result = read([loadedRecord]);
    expect(result.products.get(record.productKey)?.stock).toEqual({
      onHand: 20,
      needsVerification: false,
      itemId: 'item',
    });
    expect(result.summary.fullyStocked).toBe(true);
  });
  it('retains useful healthy stock while qualifying sparse order history', () => {
    const result = read();
    expect(result.summary).toMatchObject({
      productCount: 1,
      measuredCount: 1,
      fullyStocked: true,
      limitedHistoryCount: 1,
    });
    expect(result.products.get(record.productKey)?.reorderBy?.when).toBeNull();
    expect(result.products.get(record.productKey)?.reorderBy?.headline).toBe(
      'Not enough usage history yet',
    );
  });
  it('does not classify an empty workspace as fully stocked', () => {
    expect(read([]).summary).toMatchObject({ productCount: 0, fullyStocked: false });
  });
  it('does not turn an unknown count into zero', () => {
    const result = read([
      { ...record, recordedOnHand: null, onhand: 0, stockNeedsVerification: true },
    ]);
    expect(result.summary.fullyStocked).toBe(false);
    expect(result.products.get(record.productKey)?.stock).toEqual({
      onHand: null,
      needsVerification: true,
      itemId: 'item',
    });
  });
  it('preserves a negative recorded count for verification', () => {
    const result = read([{ ...record, recordedOnHand: -2, onhand: -2 }]);
    expect(result.products.get(record.productKey)?.stock.onHand).toBe(-2);
    expect(result.summary.countChecks).toHaveLength(1);
  });
  it('requires targets and keeps low-stock and move decisions from the engine', () => {
    expect(read([{ ...record, par: 0, parExplicit: false }]).summary).toMatchObject({
      fullyStocked: false,
      measuredCount: 0,
    });
    expect(read([{ ...record, onhand: 1, recordedOnHand: 1 }]).summary.fullyStocked).toBe(false);
    const moved = read(
      [record, { ...record, roomId: 'other', itemId: 'other', onhand: 0, recordedOnHand: 0 }],
      [],
    );
    expect(moved.summary).toMatchObject({
      fullyStocked: false,
      moveCount: 1,
      plansUnavailable: false,
    });
  });
  it('retains count conflicts and frozen-stock qualifications', () => {
    expect(read([{ ...record, stockNeedsVerification: true }]).summary.countChecks).toHaveLength(1);
    const conflict = plan();
    conflict.evidence.stockNeedsVerification = true;
    expect(read([record], [conflict]).summary).toMatchObject({
      fullyStocked: false,
      countChecks: [{ itemId: 'item', name: 'Cable 1 metre · Office' }],
    });
  });
  it('fails closed on missing, partial or failed plan reads', () => {
    for (const result of [read([record], []), read([record], null), read([record], [plan()], 2)]) {
      expect(result.summary).toMatchObject({ fullyStocked: false, plansUnavailable: true });
    }
  });
  it('does not let a dated building hide an unknown building', () => {
    const other = {
      ...record,
      buildingId: 'other',
      itemId: 'other',
      stockNeedsVerification: true as const,
    };
    const dated: ReorderByPlan = {
      ...plan(),
      status: 'dated',
      confidence: 'medium',
      daysUntilOrder: 3,
    };
    const result = read([record, other], [dated, plan(other)]);
    expect(result.products.get(record.productKey)?.reorderBy?.when).toBeNull();
    expect(result.products.get(record.productKey)?.stock.itemId).toBe('other');
    expect(result.summary.fullyStocked).toBe(false);
  });
  it('counts exact variants separately and rooms once per product', () => {
    const rows = [
      record,
      { ...record, itemId: 'second', roomId: 'second' },
      { ...record, productKey: 'cable-2m', itemId: 'long' },
    ];
    expect(read(rows).summary.productCount).toBe(2);
  });
  it('keeps the shared late-arrival qualification in the card view', () => {
    const p = plan();
    p.evidence.projection!.excluded.late = 1;
    const view = read([record], [p]).products.get(record.productKey)?.reorderBy;
    expect(JSON.stringify(view)).toMatch(/late|after/i);
  });
  it('keeps move-only conflicts visible without depending on a forecast', () => {
    const rows = [
      record,
      { ...record, itemId: 'other', roomId: 'other', onhand: 0, recordedOnHand: 0 },
    ];
    const result = buildRestockHealth({
      records: rows,
      inventoryCount: 2,
      board: buildReorderBoard(rows),
      plans: new Map(),
      countHealth: new Map([
        [
          'item',
          {
            kind: 'camera_drift',
            itemId: 'item',
            seenBefore: null,
            recorded: 20,
            changedAt: '2026-10-25T12:00:00Z',
          },
        ],
      ]),
    });
    expect(result.summary.countChecks).toEqual([
      { itemId: 'item', name: 'Cable 1 metre · Office' },
    ]);
    expect(result.summary.moveCount).toBe(1);
    expect(result.products.get(record.productKey)?.stock.needsVerification).toBe(true);
  });
  it('labels incomplete row reads as unknown product and stock totals', () => {
    const result = read([record], [plan()], 2);
    expect(result.summary.productCount).toBeNull();
    expect(result.summary.measuredCount).toBeNull();
    expect(result.products.get(record.productKey)?.stock.onHand).toBeNull();
  });
});
