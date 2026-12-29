import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COMMUTING_SOURCES,
  commutesWithReading,
  describeSinceReading,
  laterBy,
  readingSeenAt,
  sinceReadingEntries,
  type SinceReadingRow,
} from '../since-reading';

const SOAP = '33333333-3333-4333-8333-333333333333';
const RICE = '44444444-4444-4444-8444-444444444444';
const ANA = '55555555-5555-4555-8555-555555555555';
const READING = { capturedAt: '2026-10-21T10:00:00.000Z', receivedAt: '2026-10-21T10:00:04.000Z' };

function change(overrides: Partial<SinceReadingRow> = {}): SinceReadingRow {
  return {
    inventory_item_id: SOAP,
    created_at: '2026-10-21T10:20:00.000Z',
    created_by: ANA,
    source: 'vendor_delivery',
    quantity_delta: 24,
    transfer_id: null,
    undo_of_change_id: null,
    ...overrides,
  };
}

describe('COMMUTING_SOURCES', () => {
  it('is the source list stock_order_hold lets commute in its newest definition', () => {
    const sql = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261023060000_camera_release_held_readings.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const listed = /ic\.source in \(([^)]*)\)/.exec(sql.replace(/\s+/g, ' '));
    expect(listed).not.toBeNull();
    const fromSql = listed![1]!.split(',').map((value) => value.trim().replace(/'/g, ''));
    expect([...COMMUTING_SOURCES]).toEqual(fromSql);
    // A move commutes whatever its source.
    expect(sql).toContain('ic.transfer_id is not null');
    // So does an Undo: it reverses one change and counts nothing.
    expect(sql).toContain('ic.undo_of_change_id is not null');
  });
});

describe('commutesWithReading', () => {
  it.each(COMMUTING_SOURCES)('lets %s commute', (source) => {
    expect(commutesWithReading({ source, transfer_id: null })).toBe(true);
  });

  it.each(['manual', 'unknown', 'correction', 'camera', null])(
    'leaves %s to the ordering rule',
    (source) => {
      expect(commutesWithReading({ source, transfer_id: null })).toBe(false);
    },
  );

  it('lets any row with a transfer commute', () => {
    expect(commutesWithReading({ source: 'manual', transfer_id: 'transfer-1' })).toBe(true);
  });

  it('lets an Undo commute: it reverses one change and counts nothing', () => {
    expect(
      commutesWithReading({
        source: 'correction',
        transfer_id: null,
        undo_of_change_id: 'change-1',
      }),
    ).toBe(true);
    expect(
      commutesWithReading({ source: 'correction', transfer_id: null, undo_of_change_id: null }),
    ).toBe(false);
  });
});

describe('readingSeenAt', () => {
  it('takes the earlier of capture and receipt', () => {
    expect(readingSeenAt(READING)).toBe(Date.parse(READING.capturedAt));
    expect(
      readingSeenAt({ capturedAt: '2026-10-22T10:00:00.000Z', receivedAt: READING.receivedAt }),
    ).toBe(Date.parse(READING.receivedAt));
    expect(readingSeenAt({ capturedAt: null, receivedAt: null })).toBeNaN();
  });
});

describe('sinceReadingEntries', () => {
  it('keeps commuting changes to the reading’s items recorded after it was seen, oldest first', () => {
    const entries = sinceReadingEntries(
      [
        change({ created_at: '2026-10-21T10:40:00.000Z', source: 'waste', quantity_delta: -1 }),
        change(),
        change({ created_at: '2026-10-21T09:59:00.000Z' }),
        change({ source: 'manual' }),
        change({ source: 'correction', quantity_delta: -24 }),
        change({ source: 'unknown' }),
        change({ inventory_item_id: RICE }),
        change({ quantity_delta: 0 }),
      ],
      READING,
      [SOAP.toUpperCase()],
      new Map([[ANA, 'Ana']]),
    );
    expect(entries).toEqual([
      {
        inventoryItemId: SOAP,
        delta: 24,
        source: 'vendor_delivery',
        transfer: false,
        at: '2026-10-21T10:20:00.000Z',
        actor: 'Ana',
      },
      {
        inventoryItemId: SOAP,
        delta: -1,
        source: 'waste',
        transfer: false,
        at: '2026-10-21T10:40:00.000Z',
        actor: 'Ana',
      },
    ]);
  });

  it('lists an Undo, which no longer supersedes the reading, and says what it was', () => {
    const entries = sinceReadingEntries(
      [change({ source: 'correction', quantity_delta: 1, undo_of_change_id: 'change-1' })],
      READING,
      [SOAP],
      new Map([[ANA, 'Ana']]),
    );
    expect(entries).toEqual([
      {
        inventoryItemId: SOAP,
        delta: 1,
        source: 'correction',
        transfer: false,
        undo: true,
        at: '2026-10-21T10:20:00.000Z',
        actor: 'Ana',
      },
    ]);
    expect(describeSinceReading({ entries, total: 1 }, READING)?.lines).toEqual([
      '+1 from an undo 20 min later by Ana',
    ]);
  });

  it('keeps a move whatever its source, and leaves the person unnamed when unknown', () => {
    const [move] = sinceReadingEntries(
      [
        change({
          source: 'manual',
          transfer_id: 'transfer-1',
          quantity_delta: -2,
          created_by: null,
        }),
      ],
      READING,
      [SOAP],
    );
    expect(move).toMatchObject({ transfer: true, delta: -2, actor: null });
  });

  it('says nothing when the reading’s time is unknown', () => {
    expect(sinceReadingEntries([change()], { capturedAt: null, receivedAt: null }, [SOAP])).toEqual(
      [],
    );
  });
});

describe('describeSinceReading', () => {
  /** As the loader hands it over: the rows it read, and how many there are in all. */
  const since = (rows: SinceReadingRow[], total?: number) => {
    const entries = sinceReadingEntries(rows, READING, [SOAP, RICE], new Map([[ANA, 'Ana']]));
    return { entries, total: total ?? entries.length };
  };

  it('says what was recorded, how long after, and by whom', () => {
    expect(describeSinceReading(since([change()]), READING)).toEqual({
      lines: ['+24 delivered 20 min later by Ana'],
      sentence:
        'Recorded since the camera saw this: +24 delivered 20 min later by Ana. If this is the same stock, choose Nothing changed.',
    });
  });

  it.each([
    ['vendor_delivery', 3, null, '+3 delivered'],
    ['purchased', 3, null, '+3 bought'],
    ['grant_funded', 3, null, '+3 bought'],
    ['internal_transfer', -2, null, '−2 moved to another room'],
    ['transfer', 2, null, '+2 moved in from another room'],
    ['manual', -2, 'transfer-1', '−2 moved to another room'],
    ['customer_return', 1, null, '+1 returned'],
    ['return', 1, null, '+1 returned'],
    ['kitchen_use', -4, null, '−4 used'],
    ['waste', -1, null, '−1 wasted'],
    ['sample', -1, null, '−1 used as a sample'],
  ])('words %s %d', (source, delta, transfer, words) => {
    const result = describeSinceReading(
      since([change({ source, quantity_delta: delta, transfer_id: transfer, created_by: null })]),
      READING,
    );
    expect(result?.lines).toEqual([`${words} 20 min later`]);
  });

  it('names the item on each line only when the reading is tied to more than one', () => {
    const names = new Map([
      [SOAP, 'Soap'],
      [RICE, 'Rice'],
    ]);
    const result = describeSinceReading(
      since([change(), change({ inventory_item_id: RICE, quantity_delta: 6 })]),
      READING,
      names,
    );
    expect(result?.lines).toEqual([
      'Soap: +24 delivered 20 min later by Ana',
      'Rice: +6 delivered 20 min later by Ana',
    ]);
  });

  it('lists five changes at most and counts the rest', () => {
    const rows = Array.from({ length: 7 }, (_, index) =>
      change({ created_at: `2026-10-21T1${index + 1}:00:00.000Z`, created_by: null }),
    );
    const lines = describeSinceReading(since(rows), READING)?.lines;
    expect(lines).toHaveLength(6);
    expect(lines?.[5]).toBe('+2 more');
  });

  it('counts the changes the loader did not read', () => {
    // The loader reads five per card and counts the rest.
    const rows = Array.from({ length: 5 }, (_, index) =>
      change({ created_at: `2026-10-21T1${index + 1}:00:00.000Z`, created_by: null }),
    );
    const lines = describeSinceReading(since(rows, 210), READING)?.lines;
    expect(lines).toHaveLength(6);
    expect(lines?.[5]).toBe('+205 more');
  });

  it('names the close the reader actually has', () => {
    expect(
      describeSinceReading(since([change()]), READING, new Map(), 'tap Dismiss')?.sentence,
    ).toBe(
      'Recorded since the camera saw this: +24 delivered 20 min later by Ana. If this is the same stock, tap Dismiss.',
    );
  });

  it('is nothing when nothing was recorded', () => {
    expect(describeSinceReading({ entries: [], total: 0 }, READING)).toBeNull();
    expect(describeSinceReading(undefined, READING)).toBeNull();
  });
});

describe('laterBy', () => {
  it.each([
    [10_000, 'moments later'],
    [60_000, '1 min later'],
    [59 * 60_000, '59 min later'],
    [2 * 3_600_000, '2 h later'],
    [47 * 3_600_000, '47 h later'],
    [72 * 3_600_000, '3 days later'],
  ])('says %d ms as %s', (ms, words) => {
    expect(laterBy(ms)).toBe(words);
  });
});
