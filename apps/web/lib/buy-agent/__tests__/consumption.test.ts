import { describe, expect, it } from 'vitest';
import { isEligibleConsumption, selectConsumption, type InventoryChangeRow } from '../consumption';

function row(overrides: Partial<InventoryChangeRow> = {}): InventoryChangeRow {
  return {
    id: 'c1',
    inventory_item_id: 'item-1',
    quantity_delta: -2,
    source: 'manual',
    transfer_id: null,
    created_at: '2026-09-01T10:00:00.000Z',
    ...overrides,
  };
}

const NONE: ReadonlySet<string> = new Set();

describe('isEligibleConsumption', () => {
  it.each(['manual', 'camera', 'kitchen_use', 'waste'])('counts a decrease from %s', (source) => {
    expect(isEligibleConsumption(row({ source }), NONE)).toBe(true);
  });

  it('never counts a restock or a zero change', () => {
    expect(isEligibleConsumption(row({ quantity_delta: 4 }), NONE)).toBe(false);
    expect(isEligibleConsumption(row({ quantity_delta: 0 }), NONE)).toBe(false);
  });

  it('never counts a correction (the undo of a restock is a decrease, not usage)', () => {
    expect(isEligibleConsumption(row({ source: 'correction' }), NONE)).toBe(false);
  });

  it('never counts a change that was later undone', () => {
    expect(isEligibleConsumption(row({ id: 'undone' }), new Set(['undone']))).toBe(false);
  });

  it('never counts a room-to-room move, whatever its source', () => {
    expect(isEligibleConsumption(row({ transfer_id: 'move-1' }), NONE)).toBe(false);
    expect(isEligibleConsumption(row({ source: 'camera', transfer_id: 'move-1' }), NONE)).toBe(
      false,
    );
  });

  it('never counts a transfer-sourced row even when its transfer id was cleared', () => {
    expect(isEligibleConsumption(row({ source: 'internal_transfer' }), NONE)).toBe(false);
    expect(isEligibleConsumption(row({ source: 'transfer' }), NONE)).toBe(false);
  });

  it('counts a decrease with no recorded source', () => {
    expect(isEligibleConsumption(row({ source: null }), NONE)).toBe(true);
  });
});

describe('selectConsumption', () => {
  it('keeps historical consumption on its original source timeline, never upload time', () => {
    const historical = {
      ...row(),
      created_at: '2026-10-25T12:00:00.000Z',
      source_effective_at: '2026-08-26T10:00:00.000Z',
      source_business_date: null,
      is_historical: true,
      consumption_eligible: true,
      consumption_subtype: 'sale',
    };
    expect(selectConsumption([historical], NONE).get('item-1')?.[0]?.createdAt.toISOString()).toBe(
      '2026-08-26T10:00:00.000Z',
    );
  });

  it('does not turn undated historical evidence into consumption on ingestion day', () => {
    const undated = {
      ...row(),
      is_historical: true,
      consumption_eligible: true,
      source_effective_at: null,
      source_business_date: null,
    };
    expect(selectConsumption([undated], NONE).size).toBe(0);
  });

  it('groups eligible rows by item as burn-rate changes and drops the rest', () => {
    const grouped = selectConsumption(
      [
        row({ id: 'a', inventory_item_id: 'item-1', quantity_delta: -3 }),
        row({ id: 'b', inventory_item_id: 'item-2', quantity_delta: -1 }),
        row({ id: 'c', inventory_item_id: 'item-1', quantity_delta: -5, transfer_id: 't' }),
        row({ id: 'd', inventory_item_id: 'item-1', quantity_delta: 6 }),
        row({ id: 'e', inventory_item_id: 'item-1', quantity_delta: -2 }),
      ],
      new Set(['e']),
    );

    expect(grouped.get('item-1')).toEqual([
      {
        quantityDelta: -3,
        createdAt: new Date('2026-09-01T10:00:00.000Z'),
        usage: {
          seriesKey: 'item-1',
          precision: 'recorded_local',
          subtype: 'unknown',
          coverage: null,
          window: null,
        },
      },
    ]);
    expect(grouped.get('item-2')).toEqual([
      {
        quantityDelta: -1,
        createdAt: new Date('2026-09-01T10:00:00.000Z'),
        usage: {
          seriesKey: 'item-2',
          precision: 'recorded_local',
          subtype: 'unknown',
          coverage: null,
          window: null,
        },
      },
    ]);
    expect(grouped.size).toBe(2);
  });

  it('returns an empty map when nothing counts', () => {
    expect(selectConsumption([row({ quantity_delta: 1 })], NONE).size).toBe(0);
  });
});
