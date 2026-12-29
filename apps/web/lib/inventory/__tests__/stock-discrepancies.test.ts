import { describe, expect, it } from 'vitest';
import {
  buildStockDiscrepancies,
  combineStockDiscrepancies,
  countedItemOf,
  discrepancyWindows,
  describeStockDiscrepancy,
  readingRemovals,
  recountLines,
  stockDiscrepancyViewFor,
  type DiscrepancyChangeRow,
  type ScanCommitRow,
  type WaitingReadingRow,
} from '@/lib/inventory/stock-discrepancies';

const SOAP = '11111111-1111-4111-8111-111111111111';
const RICE = '22222222-2222-4222-8222-222222222222';
const READING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LATER_READING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SEEN = '2026-10-22T10:00:00.000Z';
const PANTRY = 'room-pantry';
const CLOSET = 'room-closet';

function reading(overrides: Partial<WaitingReadingRow> = {}): WaitingReadingRow {
  return {
    id: READING,
    captured_at: SEEN,
    created_at: '2026-10-22T10:00:05.000Z',
    catalog_selection: null,
    catalog_suggestion: null,
    pending_deltas: [{ source_index: 0, quantity: -3, suggested_inventory_item_id: SOAP }],
    ...overrides,
  };
}

function change(overrides: Partial<DiscrepancyChangeRow> = {}): DiscrepancyChangeRow {
  return {
    inventory_item_id: SOAP,
    created_at: '2026-10-22T11:00:00.000Z',
    source: 'manual',
    transfer_id: null,
    inference_result_id: null,
    ...overrides,
  };
}

function commit(at: string, applied: unknown[], room = PANTRY): ScanCommitRow {
  return { room_id: room, created_at: at, receipt: { applied, line_count: applied.length } };
}

const items = [
  { id: SOAP, room_id: PANTRY, quantity_on_hand: 1 },
  { id: RICE, room_id: PANTRY, quantity_on_hand: 4 },
];

describe('readingRemovals', () => {
  it('sums what one reading takes from each item it is tied to', () => {
    expect(readingRemovals(reading())).toEqual(new Map([[SOAP, 3]]));
    expect(
      readingRemovals(
        reading({
          pending_deltas: [
            { quantity: -2, inventory_item_id: SOAP.toUpperCase() },
            { quantity: -1, suggested_inventory_item_id: SOAP },
            { quantity: 4, inventory_item_id: RICE },
          ],
        }),
      ),
    ).toEqual(new Map([[SOAP, 3]]));
  });

  it('falls back to the model’s matched choice only when the gate held it back as out_of_range', () => {
    const held = (reason: string) =>
      reading({
        catalog_selection: { status: 'matched', inventory_item_id: RICE },
        catalog_suggestion: { suggested_inventory_item_id: null, reason },
        pending_deltas: [{ quantity: -1, class_name: 'Rice' }],
      });
    expect(readingRemovals(held('out_of_range'))).toEqual(new Map([[RICE, 1]]));
    // A choice held back for its unit or a duplicate row is counted in another
    // unit than the item: it says nothing about the item's count.
    for (const reason of ['unit_mismatch', 'duplicate_active_row', 'no_canonical', 'not_matched']) {
      expect(readingRemovals(held(reason)).size).toBe(0);
    }
    expect(
      readingRemovals(
        reading({
          catalog_selection: { status: 'matched', inventory_item_id: RICE },
          catalog_suggestion: null,
          pending_deltas: [{ quantity: -1 }],
        }),
      ).size,
    ).toBe(0);
    // not_on_list and uncertain name no item.
    expect(
      readingRemovals(
        reading({
          catalog_selection: { status: 'not_on_list', inventory_item_id: null },
          pending_deltas: [{ quantity: -1 }],
        }),
      ).size,
    ).toBe(0);
  });

  it('ignores additions, malformed changes and ids that are not item ids', () => {
    expect(
      readingRemovals(
        reading({
          pending_deltas: [
            { quantity: 2, suggested_inventory_item_id: SOAP },
            { quantity: -1.5, suggested_inventory_item_id: SOAP },
            { quantity: '-1', suggested_inventory_item_id: SOAP },
            { quantity: -1, suggested_inventory_item_id: 'soap' },
            null,
          ],
        }),
      ).size,
    ).toBe(0);
    expect(readingRemovals(reading({ pending_deltas: null })).size).toBe(0);
  });
});

describe('countedItemOf', () => {
  const withRequest = (requestId: unknown): ScanCommitRow => ({
    room_id: PANTRY,
    created_at: SEEN,
    receipt: { request_id: requestId, applied: [] },
  });

  it('names the one item a count covered, from its request id', () => {
    expect(countedItemOf(withRequest(`item-count:${SOAP.toUpperCase()}:${READING}`))).toBe(SOAP);
    expect(countedItemOf(withRequest(`camera-review:${READING}:${RICE}:3`))).toBe(RICE);
  });

  it('gives null for a count of the whole room, or a request id it cannot read', () => {
    expect(countedItemOf(withRequest(LATER_READING))).toBeNull();
    expect(countedItemOf(withRequest('item-count:not-an-id:x'))).toBeNull();
    expect(countedItemOf(withRequest(42))).toBeNull();
    expect(countedItemOf(commit(SEEN, []))).toBeNull();
  });
});

describe('recountLines', () => {
  it('reads the changed lines of a commit_scan_count receipt', () => {
    expect(
      recountLines(
        commit(SEEN, [
          { inventory_item_id: SOAP, previous_quantity: 5, counted_quantity: 3 },
          { inventory_item_id: RICE, previous_quantity: 2, counted_quantity: 2 },
          { inventory_item_id: 'nope', previous_quantity: 1, counted_quantity: 0 },
          { inventory_item_id: RICE, previous_quantity: '2', counted_quantity: 0 },
        ]),
      ),
    ).toEqual([{ itemId: SOAP, previous: 5, counted: 3 }]);
    expect(recountLines({ room_id: PANTRY, created_at: SEEN, receipt: null })).toEqual([]);
    expect(recountLines({ room_id: PANTRY, created_at: SEEN, receipt: { applied: 'x' } })).toEqual(
      [],
    );
  });
});

describe('buildStockDiscrepancies: a waiting reading that takes more than the records hold', () => {
  it('flags the item while the reading waits and nobody has counted it since', () => {
    const flags = buildStockDiscrepancies({
      readings: [reading()],
      items,
      changes: [],
      commits: [],
    });
    expect(flags.get(SOAP)).toEqual({
      kind: 'count_may_be_off',
      itemId: SOAP,
      resultId: READING,
      taken: 3,
      recorded: 1,
      seenAt: SEEN,
    });
    expect(flags.has(RICE)).toBe(false);
  });

  it('does not flag a take the records can cover, exactly or with room to spare', () => {
    for (const taken of [1, 0]) {
      const flags = buildStockDiscrepancies({
        readings: [
          reading({
            pending_deltas: [{ quantity: -taken - 0, suggested_inventory_item_id: SOAP }],
          }),
        ],
        items,
        changes: [],
        commits: [],
      });
      expect(flags.size).toBe(0);
    }
  });

  it('clears when a person counts or corrects the item after the camera saw it', () => {
    for (const source of ['manual', 'unknown', 'correction']) {
      const flags = buildStockDiscrepancies({
        readings: [reading()],
        items,
        changes: [change({ source })],
        commits: [],
      });
      expect(flags.has(SOAP)).toBe(false);
    }
  });

  it('stays when what happened after only added or removed stock without counting it', () => {
    const flags = buildStockDiscrepancies({
      readings: [reading()],
      items,
      changes: [
        change({ source: 'vendor_delivery' }),
        change({ source: 'kitchen_use' }),
        change({ source: 'manual', transfer_id: 'transfer-1' }),
        // A camera reading's own change is not a person's count.
        change({ source: 'camera', inference_result_id: LATER_READING }),
        // A count from before the camera saw it is the old baseline.
        change({ created_at: '2026-10-22T09:00:00.000Z' }),
      ],
      commits: [],
    });
    expect(flags.get(SOAP)?.kind).toBe('count_may_be_off');
  });

  it('names the earliest waiting reading of the item: that one is answered first', () => {
    const later = reading({
      id: LATER_READING,
      captured_at: '2026-10-22T10:30:00.000Z',
      created_at: '2026-10-22T10:30:01.000Z',
    });
    const flags = buildStockDiscrepancies({
      readings: [later, reading()],
      items,
      changes: [],
      commits: [],
    });
    expect(flags.get(SOAP)).toMatchObject({ resultId: READING, seenAt: SEEN });
  });

  it('takes the earlier of capture and receipt as when the camera saw it', () => {
    const flags = buildStockDiscrepancies({
      readings: [reading({ captured_at: '2026-10-22T12:00:00.000Z' })],
      items,
      changes: [change({ created_at: '2026-10-22T11:00:00.000Z' })],
      commits: [],
    });
    // Received at 10:00:05, before the 11:00 count: the count clears it.
    expect(flags.size).toBe(0);
  });

  it('never flags an item that is gone from the live list', () => {
    const flags = buildStockDiscrepancies({
      readings: [reading()],
      items: [{ id: RICE, room_id: PANTRY, quantity_on_hand: 4 }],
      changes: [],
      commits: [],
    });
    expect(flags.size).toBe(0);
  });
});

describe('buildStockDiscrepancies: a recount that differed', () => {
  const recount = commit('2026-10-22T08:00:00.000Z', [
    { inventory_item_id: RICE, previous_quantity: 6, counted_quantity: 4, change_id: 'c1' },
  ]);

  it('shows the newest count of the item that differed, already corrected', () => {
    const flags = buildStockDiscrepancies({ readings: [], items, changes: [], commits: [recount] });
    expect(flags.get(RICE)).toEqual({
      kind: 'recount_differed',
      itemId: RICE,
      previous: 6,
      counted: 4,
      countedAt: '2026-10-22T08:00:00.000Z',
    });
  });

  it('is replaced by a newer recount line and cleared by a later count of the item', () => {
    const newer = commit('2026-10-22T09:00:00.000Z', [
      { inventory_item_id: RICE, previous_quantity: 4, counted_quantity: 7 },
    ]);
    expect(
      buildStockDiscrepancies({ readings: [], items, changes: [], commits: [recount, newer] }).get(
        RICE,
      ),
    ).toMatchObject({ previous: 4, counted: 7 });
    const counted = change({ inventory_item_id: RICE, created_at: '2026-10-22T08:30:00.000Z' });
    expect(
      buildStockDiscrepancies({ readings: [], items, changes: [counted], commits: [recount] }).has(
        RICE,
      ),
    ).toBe(false);
    // The recount's own change has the commit's time: it does not clear it.
    const own = change({ inventory_item_id: RICE, created_at: '2026-10-22T08:00:00.000Z' });
    expect(
      buildStockDiscrepancies({ readings: [], items, changes: [own], commits: [recount] }).has(
        RICE,
      ),
    ).toBe(true);
  });

  it('is cleared by a newer agreeing count of the item’s room, which writes no line', () => {
    // A matching line leaves nothing in the receipt, so any newer count of the
    // room is taken as having counted the item.
    const agreeing = commit('2026-10-22T09:00:00.000Z', []);
    expect(
      buildStockDiscrepancies({
        readings: [],
        items,
        changes: [],
        commits: [recount, agreeing],
      }).has(RICE),
    ).toBe(false);
    // Another room's count is not a count of this item.
    const elsewhere = commit('2026-10-22T09:00:00.000Z', [], CLOSET);
    expect(
      buildStockDiscrepancies({
        readings: [],
        items,
        changes: [],
        commits: [recount, elsewhere],
      }).get(RICE),
    ).toMatchObject({ kind: 'recount_differed', counted: 4 });
    // A count of another item from its camera card is not a count of this one.
    const otherItem: ScanCommitRow = {
      room_id: PANTRY,
      created_at: '2026-10-22T09:00:00.000Z',
      receipt: { request_id: `camera-review:${READING}:${SOAP}:1`, applied: [] },
    };
    expect(
      buildStockDiscrepancies({
        readings: [],
        items,
        changes: [],
        commits: [recount, otherItem],
      }).get(RICE),
    ).toMatchObject({ kind: 'recount_differed', counted: 4 });
    // An older count of the room does not clear a newer recount.
    const older = commit('2026-10-22T07:00:00.000Z', []);
    expect(
      buildStockDiscrepancies({ readings: [], items, changes: [], commits: [recount, older] }).has(
        RICE,
      ),
    ).toBe(true);
  });

  it('is never a camera shelf count: a reading’s before count is not read at all', () => {
    // A waiting reading whose shelf count differs but whose take the records
    // cover raises nothing, whatever its quantity_evidence says.
    const shelf = reading({
      pending_deltas: [{ quantity: -1, suggested_inventory_item_id: RICE }],
    });
    expect(
      buildStockDiscrepancies({ readings: [shelf], items, changes: [], commits: [] }).size,
    ).toBe(0);
  });

  it('gives one flag per item, a waiting reading over a corrected recount', () => {
    const soapRecount = commit('2026-10-22T08:00:00.000Z', [
      { inventory_item_id: SOAP, previous_quantity: 3, counted_quantity: 1 },
    ]);
    const flags = buildStockDiscrepancies({
      readings: [reading()],
      items,
      changes: [],
      commits: [soapRecount],
    });
    expect(flags.get(SOAP)?.kind).toBe('count_may_be_off');
    expect(flags.size).toBe(1);
  });
});

describe('describeStockDiscrepancy', () => {
  it('says a waiting reading may leave the count off, with no theft wording', () => {
    const view = describeStockDiscrepancy({
      kind: 'count_may_be_off',
      itemId: SOAP,
      resultId: READING,
      taken: 3,
      recorded: 1,
      seenAt: SEEN,
    });
    expect(view).toEqual({
      kind: 'count_may_be_off',
      itemId: SOAP,
      tone: 'warn',
      label: 'Count may be off',
      sentence: 'Count may be off: the camera saw 3 taken, but the records hold 1. Count it now.',
      resultId: READING,
    });
  });

  it('says what a recount found, as already corrected', () => {
    expect(
      describeStockDiscrepancy({
        kind: 'recount_differed',
        itemId: RICE,
        previous: 6,
        counted: 4,
        countedAt: SEEN,
      }),
    ).toEqual({
      kind: 'recount_differed',
      itemId: RICE,
      tone: 'quiet',
      label: 'Recount: 2 fewer than recorded',
      sentence: 'Recount found 2 fewer than recorded. The count was corrected to 4.',
      resultId: null,
    });
    expect(
      describeStockDiscrepancy({
        kind: 'recount_differed',
        itemId: RICE,
        previous: 1,
        counted: 4,
        countedAt: SEEN,
      }).label,
    ).toBe('Recount: 3 more than recorded');
  });

  it('never uses theft or concealment words', () => {
    const words = [
      describeStockDiscrepancy({
        kind: 'count_may_be_off',
        itemId: SOAP,
        resultId: READING,
        taken: 2,
        recorded: 0,
        seenAt: SEEN,
      }),
      describeStockDiscrepancy({
        kind: 'recount_differed',
        itemId: RICE,
        previous: 5,
        counted: 0,
        countedAt: SEEN,
      }),
      describeStockDiscrepancy({
        kind: 'camera_drift',
        itemId: SOAP,
        seenBefore: 9,
        recorded: 0,
        changedAt: SEEN,
      }),
    ]
      .flatMap((view) => [view.label, view.sentence])
      .join(' ')
      .toLowerCase();
    for (const word of ['theft', 'stolen', 'steal', 'conceal', 'missing', 'loss']) {
      expect(words).not.toContain(word);
    }
  });
});

describe('a reading the gate held back for another reason', () => {
  it('raises nothing for unit_mismatch or duplicate_active_row, however much it took', () => {
    for (const reason of ['unit_mismatch', 'duplicate_active_row']) {
      const flags = buildStockDiscrepancies({
        readings: [
          reading({
            catalog_selection: { status: 'matched', inventory_item_id: SOAP },
            catalog_suggestion: { suggested_inventory_item_id: null, reason },
            pending_deltas: [{ source_index: 0, quantity: -24 }],
          }),
        ],
        items,
        changes: [],
        commits: [],
      });
      expect(flags.size).toBe(0);
    }
  });

  it('flags a choice held back as out_of_range: the take exceeds the records', () => {
    const flags = buildStockDiscrepancies({
      readings: [
        reading({
          catalog_selection: { status: 'matched', inventory_item_id: SOAP },
          catalog_suggestion: { suggested_inventory_item_id: null, reason: 'out_of_range' },
          pending_deltas: [{ source_index: 0, quantity: -2 }],
        }),
      ],
      items,
      changes: [],
      commits: [],
    });
    expect(flags.get(SOAP)).toMatchObject({ kind: 'count_may_be_off', taken: 2, recorded: 1 });
  });
});

describe('discrepancyWindows', () => {
  it('reads each item’s changes only from its earliest reading or its newest recount', () => {
    const later = reading({
      id: LATER_READING,
      captured_at: '2026-10-22T12:00:00.000Z',
      created_at: '2026-10-22T12:00:01.000Z',
    });
    const windows = discrepancyWindows({
      readings: [later, reading()],
      commits: [
        commit('2026-10-22T08:00:00.000Z', [
          { inventory_item_id: RICE, previous_quantity: 6, counted_quantity: 4 },
        ]),
        commit('2026-10-22T06:00:00.000Z', [
          { inventory_item_id: RICE, previous_quantity: 9, counted_quantity: 6 },
        ]),
      ],
    });
    expect(windows).toEqual(
      new Map([
        [SOAP, SEEN],
        [RICE, '2026-10-22T08:00:00.000Z'],
      ]),
    );
  });
});

describe('stockDiscrepancyViewFor', () => {
  it('finds an item’s flag whatever the case of its id, or gives null', () => {
    const flags = buildStockDiscrepancies({
      readings: [reading()],
      items,
      changes: [],
      commits: [],
    });
    expect(stockDiscrepancyViewFor(flags, SOAP.toUpperCase())?.label).toBe('Count may be off');
    expect(stockDiscrepancyViewFor(flags, RICE)).toBeNull();
  });
});

describe('combineStockDiscrepancies', () => {
  it('gives a row of several rooms one flag, a waiting reading first', () => {
    const warn = describeStockDiscrepancy({
      kind: 'count_may_be_off',
      itemId: SOAP,
      resultId: READING,
      taken: 3,
      recorded: 1,
      seenAt: SEEN,
    });
    const quiet = describeStockDiscrepancy({
      kind: 'recount_differed',
      itemId: RICE,
      previous: 6,
      counted: 4,
      countedAt: SEEN,
    });
    expect(combineStockDiscrepancies([quiet, null, warn])).toBe(warn);
    expect(combineStockDiscrepancies([undefined, quiet])).toBe(quiet);
    expect(combineStockDiscrepancies([null, undefined])).toBeNull();
  });
});

describe('buildStockDiscrepancies: a camera drift write (20261023193000)', () => {
  const drift = (at: string, seenBefore: number | null = 9, recorded = 4) => ({
    id: `drift-${at}`,
    created_at: at,
    receipt: {
      inventory_item_id: SOAP.toUpperCase(),
      acceptance: 'autonomous_drift',
      drift: { seen_before: seenBefore, recorded },
    },
  });
  const automatic = (at: string) => ({
    id: `auto-${at}`,
    created_at: at,
    receipt: { inventory_item_id: SOAP, acceptance: 'autonomous' },
  });
  const input = (overrides: Partial<Parameters<typeof buildStockDiscrepancies>[0]> = {}) => ({
    readings: [],
    items,
    changes: [],
    commits: [],
    ...overrides,
  });

  it('flags the item whose newest automatic camera write changed a count the camera saw differ', () => {
    expect(buildStockDiscrepancies(input({ automaticWrites: [drift(SEEN)] })).get(SOAP)).toEqual({
      kind: 'camera_drift',
      itemId: SOAP,
      seenBefore: 9,
      recorded: 4,
      changedAt: SEEN,
    });
  });

  it('clears when a later automatic write saw the count the records held', () => {
    const later = '2026-10-22T12:00:00.000Z';
    expect(
      buildStockDiscrepancies(input({ automaticWrites: [automatic(later), drift(SEEN)] })).has(
        SOAP,
      ),
    ).toBe(false);
    // An older matching write does not.
    expect(
      buildStockDiscrepancies(
        input({ automaticWrites: [automatic('2026-10-22T08:00:00.000Z'), drift(SEEN)] }),
      ).get(SOAP)?.kind,
    ).toBe('camera_drift');
  });

  it('clears when a person counts the item, or its room, after the write', () => {
    expect(
      buildStockDiscrepancies(input({ automaticWrites: [drift(SEEN)], changes: [change()] })).has(
        SOAP,
      ),
    ).toBe(false);
    expect(
      buildStockDiscrepancies(
        input({
          automaticWrites: [drift(SEEN)],
          commits: [commit('2026-10-22T11:00:00.000Z', [])],
        }),
      ).has(SOAP),
    ).toBe(false);
    // A delivery after it adds stock without counting it: the flag stays.
    expect(
      buildStockDiscrepancies(
        input({ automaticWrites: [drift(SEEN)], changes: [change({ source: 'vendor_delivery' })] }),
      ).has(SOAP),
    ).toBe(true);
  });

  it('clears on Count now of the item, even when the count confirms the record', () => {
    const itemCount = (item: string): ScanCommitRow => ({
      room_id: PANTRY,
      created_at: '2026-10-22T11:00:00.000Z',
      // A count that matched writes no line: only the request id names the item.
      receipt: { request_id: `item-count:${item}:${READING}`, applied: [], line_count: 1 },
    });
    expect(
      buildStockDiscrepancies(
        input({ automaticWrites: [drift(SEEN)], commits: [itemCount(SOAP)] }),
      ).has(SOAP),
    ).toBe(false);
    // Counting another item of the same room is not a count of this one.
    expect(
      buildStockDiscrepancies(
        input({ automaticWrites: [drift(SEEN)], commits: [itemCount(RICE)] }),
      ).get(SOAP)?.kind,
    ).toBe('camera_drift');
  });

  it('gives way to a waiting reading that takes more than the records hold', () => {
    expect(
      buildStockDiscrepancies(input({ readings: [reading()], automaticWrites: [drift(SEEN)] })).get(
        SOAP,
      )?.kind,
    ).toBe('count_may_be_off');
  });

  it('uses the stored counted item identities even for a partial scan that changed nothing', () => {
    for (const [counted, remains] of [
      [SOAP, false],
      [RICE, true],
    ] as const) {
      expect(
        buildStockDiscrepancies(
          input({
            automaticWrites: [drift(SEEN)],
            commits: [
              {
                room_id: PANTRY,
                created_at: '2026-10-22T11:00:00.000Z',
                receipt: {
                  request_id: 'mobile-scan',
                  applied: [],
                  counted_inventory_item_ids: [counted],
                },
              },
            ],
          }),
        ).has(SOAP),
      ).toBe(remains);
    }
  });

  it('ignores receipts it cannot read and items gone from the live list', () => {
    const broken = { id: 'x', created_at: SEEN, receipt: { acceptance: 'autonomous_drift' } };
    const noRecord = {
      id: 'y',
      created_at: SEEN,
      receipt: {
        inventory_item_id: RICE,
        acceptance: 'autonomous_drift',
        drift: { seen_before: 2 },
      },
    };
    const gone = {
      ...drift(SEEN),
      receipt: {
        ...drift(SEEN).receipt,
        inventory_item_id: '33333333-3333-4333-8333-333333333333',
      },
    };
    expect(buildStockDiscrepancies(input({ automaticWrites: [broken, noRecord, gone] })).size).toBe(
      0,
    );
  });

  it('opens a window from the write, so a later count is read', () => {
    expect(
      discrepancyWindows({ readings: [], commits: [], automaticWrites: [drift(SEEN)] }),
    ).toEqual(new Map([[SOAP, SEEN]]));
  });

  it('says what the camera saw and asks for a count', () => {
    const seen = describeStockDiscrepancy({
      kind: 'camera_drift',
      itemId: SOAP,
      seenBefore: 9,
      recorded: 4,
      changedAt: SEEN,
    });
    expect(seen).toMatchObject({ tone: 'warn', label: 'Count may be off', resultId: null });
    expect(seen.sentence).toBe(
      'Count may be off: the camera saw 9 on the shelf when it changed the count, and the records held 4. Count it to be sure.',
    );
    expect(
      describeStockDiscrepancy({
        kind: 'camera_drift',
        itemId: SOAP,
        seenBefore: null,
        recorded: 4,
        changedAt: SEEN,
      }).sentence,
    ).toBe(
      'Count may be off: the camera couldn’t see how many were on the shelf when it changed the count, and the records held 4. Count it to be sure.',
    );
  });
});
