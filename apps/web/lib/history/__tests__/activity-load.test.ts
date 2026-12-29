import { describe, it, expect } from 'vitest';
import { loadTimelineActivity } from '../activity-load';
import { loadMobileTimeline } from '@/lib/mobile/timeline-load';

interface QueryResult {
  data: unknown[];
  error: null;
}

// Thenable query-builder stub: every filter/transform returns the chain; awaiting
// it (or its .limit()) resolves the table's rows. Matches how the loader ends
// each query at .eq(...) or .order().limit(...).
interface Chain extends PromiseLike<QueryResult> {
  select: () => Chain;
  eq: () => Chain;
  order: () => Chain;
  limit: () => Promise<QueryResult>;
}

function table(rows: unknown[]): Chain {
  const result: QueryResult = { data: rows, error: null };
  const chain: Chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: () => Promise.resolve(result),
    then: (onfulfilled) => Promise.resolve(result).then(onfulfilled),
  };
  return chain;
}

function mockSb(tables: Record<string, unknown[]>) {
  return { from: (t: string) => table(tables[t] ?? []) };
}

const TABLES = {
  inventory_items: [
    { id: 'i-soda', display_name: 'Soda', quantity_on_hand: 6, room_id: 'r-med' },
    { id: 'i-soda2', display_name: 'Soda', quantity_on_hand: 10, room_id: 'r-base' },
  ],
  inventory_changes: [
    // Transfer legs (newest first): +6 into Med Room, −6 out of Basement.
    {
      id: 'c-in',
      inventory_item_id: 'i-soda',
      quantity_delta: 6,
      source: 'transfer',
      created_at: '2026-07-16T11:00:00Z',
      transfer_id: 't-1',
      created_by: 'u-chris',
    },
    {
      id: 'c-out',
      inventory_item_id: 'i-soda2',
      quantity_delta: -6,
      source: 'transfer',
      created_at: '2026-07-16T11:00:00Z',
      transfer_id: 't-1',
      created_by: 'u-chris',
    },
    // A vendor delivery into the basement item.
    {
      id: 'c-recv',
      inventory_item_id: 'i-soda2',
      quantity_delta: 12,
      source: 'vendor_delivery',
      created_at: '2026-07-15T09:00:00Z',
      transfer_id: null,
      created_by: 'u-jeff',
    },
  ],
  transfers: [
    {
      id: 't-1',
      display_name: 'Soda',
      quantity: 6,
      from_room_id: 'r-base',
      to_room_id: 'r-med',
      created_at: '2026-07-16T11:00:00Z',
      created_by: 'u-chris',
    },
  ],
  rooms: [
    { id: 'r-base', name: 'Basement Storage' },
    { id: 'r-med', name: 'Med Room' },
  ],
  users: [
    { id: 'u-chris', name: 'Chris', email: 'chris@x.com' },
    // No display name — the "who" must fall back to a name derived from email.
    { id: 'u-jeff', name: null, email: 'jeffrey@x.com' },
  ],
};

describe('loadTimelineActivity', () => {
  it('answers "who moved soda" — one collapsed move with who, from, and to', async () => {
    const r = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
      item: 'soda',
      direction: 'moves',
    });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({
      event: 'moved',
      item: 'Soda',
      quantity: 6,
      fromRoom: 'Basement Storage',
      toRoom: 'Med Room',
      who: 'Chris',
    });
  });

  it('answers "what came into Basement Storage" — received rows with an email-derived who', async () => {
    const r = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
      location: 'basement',
      direction: 'in',
    });
    expect(r.room).toBe('Basement Storage');
    const received = r.events.find((e) => e.event === 'received');
    expect(received).toMatchObject({ item: 'Soda', quantity: 12 });
    // u-jeff has no display name — who falls back to the email-derived name.
    expect(received?.who).toMatch(/jeffrey/i);
  });

  it('relays the available rooms instead of guessing on an unknown location', async () => {
    const r = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
      location: 'garage',
    });
    expect(r.events).toHaveLength(0);
    expect(r.availableRooms).toEqual(['Basement Storage', 'Med Room']);
  });

  it('filters to one person and relays available people on a person miss', async () => {
    const hit = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
      person: 'chris',
    });
    expect(hit.person).toBe('Chris');
    expect(hit.events.every((e) => e.who === 'Chris')).toBe(true);
    expect(hit.events.some((e) => e.event === 'moved')).toBe(true);

    const miss = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
      person: 'nobody',
    });
    expect(miss.events).toHaveLength(0);
    expect(miss.availablePeople).toHaveLength(2);
  });

  it('reports when bounded source reads may have truncated the timeline', async () => {
    const manyChanges = Array.from({ length: 300 }, (_, index) => ({
      id: `c-${index}`,
      inventory_item_id: 'i-soda2',
      quantity_delta: -1,
      source: 'manual',
      created_at: new Date(Date.UTC(2026, 6, 16, 10, 0) - index * 600_000).toISOString(),
      transfer_id: null,
      created_by: 'u-jeff',
    }));

    const result = await loadTimelineActivity(
      mockSb({ ...TABLES, inventory_changes: manyChanges }) as never,
      'org-1',
      {},
    );

    expect(result.events).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });
});

it('keeps camera timeline restricted to an exact room even when names repeat', async () => {
  const tables = { ...TABLES, rooms: TABLES.rooms.map((room) => ({ ...room, name: 'Supply' })) };
  const result = await loadTimelineActivity(mockSb(tables) as never, 'org-1', {
    roomId: 'r-med',
    source: 'deliveries',
  });
  expect(result.events).toEqual([]);
});
it('never widens an unknown or foreign camera room into the org timeline', async () => {
  const result = await loadTimelineActivity(mockSb(TABLES) as never, 'org-1', {
    roomId: 'foreign-room',
  });
  expect(result.events).toEqual([]);
});

describe('mobile activity details through the shared pipeline', () => {
  const change = (id: string, delta: number, minute: number, extra = {}) => ({
    id,
    inventory_item_id: 'i-soda',
    quantity_delta: delta,
    source: 'manual',
    created_at: `2026-07-16T12:${String(minute).padStart(2, '0')}:00Z`,
    transfer_id: null,
    created_by: 'u-chris',
    ...extra,
  });

  it('preserves grouped balances, child IDs and individual undo eligibility', async () => {
    const result = await loadMobileTimeline(
      mockSb({
        ...TABLES,
        inventory_items: [{ ...TABLES.inventory_items[0], unit: 'cans' }],
        inventory_changes: [change('new', 2, 2), change('old', 1, 1)],
      }) as never,
      'org-1',
      { details: '1' },
    );

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      count: 2,
      delta: 3,
      detail: {
        kind: 'change',
        state: 'applied',
        before: 3,
        after: 6,
        unit: 'cans',
        itemId: 'i-soda',
        roomId: 'r-med',
        actorId: 'u-chris',
        rawChangeIds: ['new', 'old'],
        undoable: false,
        children: [
          { id: 'new', before: 4, after: 6, delta: 2, undoable: true },
          { id: 'old', before: 3, after: 4, delta: 1, undoable: true },
        ],
      },
    });
  });

  it('keeps correction links separate and excludes both sides from undo', async () => {
    const result = await loadMobileTimeline(
      mockSb({
        ...TABLES,
        inventory_changes: [
          change('correction', -2, 3, { source: 'correction', undo_of_change_id: 'original' }),
          change('original', 2, 2),
        ],
      }) as never,
      'org-1',
      { details: '1' },
    );
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.detail).toMatchObject({
      state: 'correction',
      undoOfChangeId: 'original',
      undoable: false,
    });
    expect(result.events[1]?.detail).toMatchObject({
      state: 'corrected',
      undoneByChangeId: 'correction',
      undoable: false,
    });
  });

  it('uses unknown balances for missing inventory and humanizes notes', async () => {
    const result = await loadMobileTimeline(
      mockSb({
        ...TABLES,
        inventory_items: [],
        inventory_changes: [
          change('unknown', -2, 2, { notes: '{"kind":"user_stated","ref_id":"private"}' }),
        ],
      }) as never,
      'org-1',
      { details: '1' },
    );
    expect(result.events[0]?.detail).toMatchObject({
      before: null,
      after: null,
      unit: null,
      roomId: null,
      note: 'entered manually',
      undoable: false,
    });
  });

  it('does not offer a positive undo that would make current inventory negative', async () => {
    const result = await loadMobileTimeline(
      mockSb({
        ...TABLES,
        inventory_changes: [change('large-receipt', 8, 2)],
      }) as never,
      'org-1',
      { details: '1' },
    );
    expect(result.events[0]?.detail?.undoable).toBe(false);
  });

  it('keeps transfers ledger-backed and exposes both room IDs without a fake balance', async () => {
    const result = await loadMobileTimeline(mockSb(TABLES) as never, 'org-1', {
      details: '1',
      direction: 'moves',
    });
    expect(result.events[0]?.detail).toMatchObject({
      kind: 'transfer',
      state: 'applied',
      before: null,
      after: null,
      itemId: null,
      fromRoomId: 'r-base',
      toRoomId: 'r-med',
      rawChangeIds: ['c-in', 'c-out'],
      undoable: false,
    });
    const missingLegs = await loadMobileTimeline(
      mockSb({ ...TABLES, inventory_changes: [] }) as never,
      'org-1',
      { details: '1' },
    );
    expect(missingLegs.events).toEqual([]);
  });

  it('returns rearrangements only for opted-in clients and never marks them applied', async () => {
    const tables = {
      ...TABLES,
      inference_results: [
        {
          id: 'rearranged',
          captured_at: '2026-07-16T13:00:00Z',
          source_room_id: 'r-med',
          summary: { event_type: 'rearranged' },
        },
      ],
    };
    const rich = await loadMobileTimeline(mockSb(tables) as never, 'org-1', { details: '1' });
    expect(rich.events[0]).toMatchObject({
      event: 'rearranged',
      quantity: 0,
      detail: {
        kind: 'camera_info',
        state: 'count_unchanged',
        before: null,
        after: null,
        rawChangeIds: [],
        children: [],
        undoable: false,
      },
    });
    const legacy = await loadMobileTimeline(mockSb(tables) as never, 'org-1', {});
    expect(legacy.events.some((event) => event.event === 'rearranged')).toBe(false);
    expect(legacy.events.every((event) => !('detail' in event))).toBe(true);
  });

  it('retains the 50-event limit and does not expose detail outside the requested room', async () => {
    const tables = {
      ...TABLES,
      inventory_changes: Array.from({ length: 300 }, (_, index) => ({
        ...change(`c-${index}`, -1, 1),
        created_at: new Date(Date.UTC(2026, 6, 16, 10) - index * 600_000).toISOString(),
      })),
    };
    const rich = await loadMobileTimeline(mockSb(tables) as never, 'org-1', {
      details: '1',
      roomId: 'r-med',
    });
    expect(rich.events).toHaveLength(50);
    expect(rich.truncated).toBe(true);
    expect(rich.events.every((event) => event.detail?.roomId === 'r-med')).toBe(true);
    const other = await loadMobileTimeline(mockSb(tables) as never, 'org-1', {
      details: '1',
      roomId: 'r-base',
    });
    expect(other.events).toEqual([]);
  });
});
