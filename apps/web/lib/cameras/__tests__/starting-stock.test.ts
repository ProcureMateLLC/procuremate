import { describe, expect, it } from 'vitest';
import {
  buildCommitLines,
  buildStartingStockPlan,
  draftEntryState,
  draftProgress,
  firstUncountedCamera,
  keepRest,
  mergeDraft,
  parseStoredDraft,
  saveHint,
  pauseStatus,
  plainStartingStockRefusal,
  startingStockPreflightSchema,
  startingStockReceiptSchema,
  startingStockRefusalKind,
  startingStockSavedSchema,
  startingStockTicketSchema,
  startingStockUnitLabel,
  STARTING_STOCK_REFUSALS,
  timeLeft,
  toggleKeep,
  type StartingStockDraft,
  type StartingStockPreflight,
  type StartingStockTicketItem,
} from '../starting-stock';

const NOW = '2026-10-21T15:00:00.000Z';
const now = new Date(NOW);
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

const cameraId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a01';
const roomId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a02';
const otherCamera = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a03';
const readingA = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a11';
const readingB = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a12';
const readingC = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a13';
const itemA = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a21';
const itemB = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a22';
const itemC = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a23';

function preflight(overrides: Partial<StartingStockPreflight> = {}): StartingStockPreflight {
  return {
    camera_id: cameraId,
    camera_status: 'active',
    helper_linked: true,
    room: { id: roomId, name: 'Pantry', countable: true },
    area_drawn: true,
    item_count: 3,
    item_limit: 500,
    room_cameras: [
      {
        camera_id: cameraId,
        status: 'active',
        paused_at: null,
        pause_confirmed_at: null,
        helper_last_heartbeat_at: minutesAgo(0.5),
      },
    ],
    waiting_total: 0,
    waiting: [],
    last_confirmed_at: null,
    auto_apply_policy_bound: false,
    server_now: NOW,
    ...overrides,
  };
}

const plan = (input: StartingStockPreflight, visible: string[] = []) =>
  buildStartingStockPlan(input, new Set(visible), now);

describe('startingStockPreflightSchema', () => {
  it('parses the RPC shape, including Postgres timestamps and a missing room', () => {
    const parsed = startingStockPreflightSchema.parse({
      ...preflight({ room: null }),
      room_cameras: [
        {
          camera_id: cameraId,
          status: 'paused',
          paused_at: '2026-10-21T14:58:01.123456+00:00',
          pause_confirmed_at: null,
          helper_last_heartbeat_at: null,
        },
      ],
      waiting: [
        {
          kind: 'inference_result',
          id: readingA,
          status: 'pending',
          created_at: '2026-10-21T14:59:00.5+00:00',
          camera_id: null,
        },
      ],
    });
    expect(parsed.room).toBeNull();
    expect(parsed.room_cameras[0]!.paused_at).toBe('2026-10-21T14:58:01.123456+00:00');
  });
});

describe('buildStartingStockPlan blockers', () => {
  it('is ready when every check passes', () => {
    const result = plan(preflight());
    expect(result.state).toBe('ready');
    expect(result.blockers).toEqual([]);
    expect(result.cameras).toEqual({ count: 1, activeCount: 1, pausedIds: [] });
    expect(result.roomName).toBe('Pantry');
    expect(Object.keys(result).sort()).toEqual(
      [
        'blockers',
        'cameras',
        'lastCountedLabel',
        'pause',
        'policyWarning',
        'roomName',
        'state',
        'waiting',
      ].sort(),
    );
  });

  it('names a camera with no room, and nothing that depends on the room', () => {
    const result = plan(preflight({ room: null, area_drawn: false, item_count: 0 }));
    expect(result.state).toBe('blocked');
    expect(result.blockers).toEqual([
      {
        code: 'no_room',
        message: "This camera isn't in a room yet.",
        action: { label: 'Choose its room', href: '/settings/cameras' },
      },
    ]);
  });

  it('treats Unassigned or Receiving as no room', () => {
    const result = plan(preflight({ room: { id: roomId, name: 'Unassigned', countable: false } }));
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['no_room']);
  });

  it('names an unlinked camera', () => {
    expect(plan(preflight({ helper_linked: false })).blockers).toEqual([
      {
        code: 'not_linked',
        message: "This camera isn't linked to a camera computer.",
        action: { label: 'Open camera setup', href: '/camera/connect' },
      },
    ]);
  });

  it('names a camera that is not set up for monitoring', () => {
    expect(plan(preflight({ camera_status: 'discovered' })).blockers).toEqual([
      {
        code: 'not_monitoring',
        message: 'Finish setting up this camera before counting.',
        action: { label: 'Open camera setup', href: '/camera/connect' },
      },
    ]);
    expect(plan(preflight({ camera_status: 'paused' })).blockers).toEqual([]);
  });

  it('names a missing watched area', () => {
    expect(plan(preflight({ area_drawn: false })).blockers).toEqual([
      {
        code: 'no_area',
        message: 'Draw the area the camera watches first.',
        action: { label: 'Edit watched area', href: `/camera/connect?edit_camera=${cameraId}` },
      },
    ]);
  });

  it('names an empty room', () => {
    expect(plan(preflight({ item_count: 0 })).blockers).toEqual([
      {
        code: 'no_items',
        message: 'Add the products kept in Pantry first.',
        action: { label: 'Add products', href: '/inventory' },
      },
    ]);
  });

  it('names a room over the product limit, with the next step', () => {
    expect(plan(preflight({ item_count: 501 })).blockers).toEqual([
      {
        code: 'too_many_items',
        message: 'Pantry has more than 500 products. Counting here works for rooms with up to 500.',
        action: { label: 'Move products to another room', href: '/locations' },
      },
    ]);
  });

  it('lists every blocker at once, and blocks even with waiting readings', () => {
    const result = plan(
      preflight({
        helper_linked: false,
        area_drawn: false,
        waiting_total: 1,
        waiting: [
          {
            kind: 'inference_result',
            id: readingA,
            status: 'needs_review',
            created_at: minutesAgo(30),
            camera_id: cameraId,
          },
        ],
      }),
    );
    expect(result.state).toBe('blocked');
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['not_linked', 'no_area']);
  });
});

describe('buildStartingStockPlan waiting readings', () => {
  it('asks before discarding and sorts each reading into one kind', () => {
    const result = plan(
      preflight({
        waiting_total: 4,
        waiting: [
          {
            kind: 'inference_result',
            id: readingA,
            status: 'pending',
            created_at: minutesAgo(9),
            camera_id: cameraId,
          },
          {
            kind: 'inference_result',
            id: readingB,
            status: 'needs_review',
            created_at: minutesAgo(20),
            camera_id: cameraId,
          },
          {
            kind: 'inference_result',
            id: readingC,
            status: 'pending',
            created_at: minutesAgo(10),
            camera_id: cameraId,
          },
          {
            kind: 'camera_event',
            id: otherCamera,
            status: 'needs_review',
            created_at: minutesAgo(60 * 24 * 3),
            camera_id: cameraId,
          },
        ],
      }),
      [readingB],
    );
    expect(result.state).toBe('needs_discard');
    expect(result.waiting).toMatchObject({ total: 4, inReviewList: 1, older: 2, processing: 1 });
    expect(result.waiting.rows.map((row) => [row.id, row.kind])).toEqual([
      [readingA, 'processing'],
      [readingB, 'in_review_list'],
      [readingC, 'older'],
      [otherCamera, 'older'],
    ]);
    expect(result.waiting.rows[0]!.when).toBe('9 minutes ago');
    expect(result.waiting.reviewHref).toBe(`/inventory/review?camera=${cameraId}`);
  });

  it('opens the whole review list when a reading there came from another camera', () => {
    const result = plan(
      preflight({
        waiting_total: 2,
        waiting: [
          {
            kind: 'inference_result',
            id: readingA,
            status: 'needs_review',
            created_at: minutesAgo(20),
            camera_id: cameraId,
          },
          {
            kind: 'inference_result',
            id: readingB,
            status: 'needs_review',
            created_at: minutesAgo(30),
            camera_id: otherCamera,
          },
        ],
      }),
      [readingA, readingB],
    );
    expect(result.waiting.reviewHref).toBe('/inventory/review');
  });

  it('shows at most five rows but counts all of them', () => {
    const waiting = Array.from({ length: 7 }, (_, index) => ({
      kind: 'inference_result' as const,
      id: `0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1b0${index}`,
      status: 'needs_review',
      created_at: minutesAgo(30 + index),
      camera_id: cameraId,
    }));
    const result = plan(preflight({ waiting_total: 60, waiting }));
    expect(result.waiting.total).toBe(60);
    expect(result.waiting.older).toBe(7);
    expect(result.waiting.rows).toHaveLength(5);
  });
});

describe('buildStartingStockPlan room details', () => {
  it('counts the room’s network cameras and flags a bound counting policy', () => {
    const result = plan(
      preflight({
        auto_apply_policy_bound: true,
        last_confirmed_at: minutesAgo(60 * 24 * 2),
        room_cameras: [
          {
            camera_id: cameraId,
            status: 'active',
            paused_at: null,
            pause_confirmed_at: null,
            helper_last_heartbeat_at: null,
          },
          {
            camera_id: otherCamera,
            status: 'paused',
            paused_at: minutesAgo(90),
            pause_confirmed_at: minutesAgo(88),
            helper_last_heartbeat_at: null,
          },
        ],
      }),
    );
    expect(result.cameras).toEqual({ count: 2, activeCount: 1, pausedIds: [otherCamera] });
    expect(result.policyWarning).toBe(true);
    expect(result.lastCountedLabel).toBe('Last counted 2 days ago');
  });

  it('says a room was never counted', () => {
    expect(plan(preflight()).lastCountedLabel).toBe('Not counted yet');
  });
});

describe('pauseStatus', () => {
  const paused = (
    pausedAt: string | null,
    heartbeatAt: string | null,
    confirmedAt: string | null = null,
  ): StartingStockPreflight['room_cameras'][number] => ({
    camera_id: cameraId,
    status: 'paused',
    paused_at: pausedAt,
    pause_confirmed_at: confirmedAt,
    helper_last_heartbeat_at: heartbeatAt,
  });
  const status = (cameras: StartingStockPreflight['room_cameras']) =>
    pauseStatus(preflight({ room_cameras: cameras }));

  it('is confirmed when no paused camera waits for confirmation', () => {
    expect(status([])).toBe('confirmed');
    expect(status([paused(minutesAgo(1), minutesAgo(0.2), minutesAgo(0.1))])).toBe('confirmed');
    expect(
      status([
        {
          camera_id: cameraId,
          status: 'active',
          paused_at: null,
          pause_confirmed_at: null,
          helper_last_heartbeat_at: minutesAgo(0.2),
        },
      ]),
    ).toBe('confirmed');
  });

  it('waits for an online camera computer during the first three minutes', () => {
    expect(status([paused(minutesAgo(1), minutesAgo(0.2))])).toBe('waiting');
    expect(status([paused(minutesAgo(2.99), minutesAgo(0.2))])).toBe('waiting');
  });

  it('is stuck once an online camera computer has not confirmed for three minutes', () => {
    expect(status([paused(minutesAgo(3), minutesAgo(0.2))])).toBe('stuck');
    expect(status([paused(null, minutesAgo(0.2))])).toBe('stuck');
  });

  it('is stuck only when every online unconfirmed camera has waited, as the save does', () => {
    expect(
      status([
        paused(minutesAgo(5), minutesAgo(0.2)),
        { ...paused(minutesAgo(1), minutesAgo(0.2)), camera_id: otherCamera },
      ]),
    ).toBe('waiting');
  });

  it('is offline when every unconfirmed camera’s computer was silent for three minutes', () => {
    expect(status([paused(minutesAgo(1), minutesAgo(3))])).toBe('offline');
    expect(status([paused(minutesAgo(1), null)])).toBe('offline');
    expect(status([paused(minutesAgo(1), minutesAgo(2.99))])).toBe('waiting');
  });
});

describe('startingStockUnitLabel', () => {
  it('counts in the room unit', () => {
    expect(startingStockUnitLabel('box', 'case')).toBe('Count in boxes');
    expect(startingStockUnitLabel('Boxes', null)).toBe('Count in Boxes');
  });

  it('falls back to the product unit when the room unit is blank', () => {
    expect(startingStockUnitLabel(null, 'case')).toBe('Count in cases');
    expect(startingStockUnitLabel('  ', 'bottle')).toBe('Count in bottles');
  });

  it('counts single items one by one', () => {
    for (const unit of ['each', 'ea', 'pcs', 'unit', 'units', 'piece']) {
      expect(startingStockUnitLabel(unit, 'case')).toBe('Count each one');
    }
    expect(startingStockUnitLabel(null, null)).toBe('Count each one');
    expect(startingStockUnitLabel('', 'ea')).toBe('Count each one');
  });
});

describe('the count draft', () => {
  const items: StartingStockTicketItem[] = [
    {
      inventory_item_id: itemA,
      display_name: 'Soap',
      unit: 'box',
      canonical_unit: null,
      quantity_on_hand: 4,
    },
    {
      inventory_item_id: itemB,
      display_name: 'Rice',
      unit: null,
      canonical_unit: 'bag',
      quantity_on_hand: 2,
    },
    {
      inventory_item_id: itemC,
      display_name: 'Tea',
      unit: null,
      canonical_unit: null,
      quantity_on_hand: 0,
    },
  ];

  it('keeps entries for items still in the count and drops removed ones', () => {
    const removed = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a29';
    const draft: StartingStockDraft = {
      [itemA]: { kind: 'count', value: '3' },
      [removed]: { kind: 'count', value: '9' },
      [itemB]: { kind: 'keep' },
    };
    expect(mergeDraft(draft, items)).toEqual({
      [itemA]: { kind: 'count', value: '3' },
      [itemB]: { kind: 'keep' },
    });
  });

  it('keeps the recorded count only for rows left blank', () => {
    const draft: StartingStockDraft = {
      [itemA]: { kind: 'count', value: '3' },
      [itemB]: { kind: 'count', value: '' },
    };
    expect(keepRest(items, draft)).toEqual({
      [itemA]: { kind: 'count', value: '3' },
      [itemB]: { kind: 'keep' },
      [itemC]: { kind: 'keep' },
    });
  });

  it('never turns something typed into a keep, even when it is not a whole number', () => {
    const draft: StartingStockDraft = {
      [itemA]: { kind: 'count', value: '2.5' },
      [itemB]: { kind: 'count', value: '-1' },
    };
    expect(keepRest(items, draft)).toEqual({ ...draft, [itemC]: { kind: 'keep' } });
  });

  it('tells a blank row from one that needs a whole number', () => {
    expect(draftEntryState(undefined)).toBe('blank');
    expect(draftEntryState({ kind: 'count', value: '' })).toBe('blank');
    expect(draftEntryState({ kind: 'count', value: '0' })).toBe('counted');
    expect(draftEntryState({ kind: 'keep' })).toBe('kept');
    for (const value of ['1.5', '-1', '1e3', '2147483648']) {
      expect(draftEntryState({ kind: 'count', value })).toBe('invalid');
    }
  });

  it('reports how far the count has got', () => {
    expect(
      draftProgress(items, {
        [itemA]: { kind: 'count', value: '3' },
        [itemB]: { kind: 'keep' },
        [itemC]: { kind: 'count', value: '1.5' },
      }),
    ).toEqual({ counted: 1, kept: 1, blank: 0, invalid: 1 });
    expect(draftProgress(items, {})).toEqual({ counted: 0, kept: 0, blank: 3, invalid: 0 });
  });

  it('remembers a typed number while a product keeps its recorded count', () => {
    const typed: StartingStockDraft = { [itemA]: { kind: 'count', value: '7' } };
    const kept = toggleKeep(typed, itemA);
    expect(kept).toEqual({ [itemA]: { kind: 'keep', typed: '7' } });
    expect(buildCommitLines(items.slice(0, 1), kept)).toEqual([
      { inventory_item_id: itemA, keep_recorded: true },
    ]);
    expect(toggleKeep(kept, itemA)).toEqual(typed);
    expect(toggleKeep({}, itemB)).toEqual({ [itemB]: { kind: 'keep' } });
    expect(toggleKeep({ [itemB]: { kind: 'keep' } }, itemB)).toEqual({
      [itemB]: { kind: 'count', value: '' },
    });
  });

  it('builds one line per item, counted or kept', () => {
    expect(
      buildCommitLines(items, {
        [itemA]: { kind: 'count', value: '3' },
        [itemB]: { kind: 'keep' },
        [itemC]: { kind: 'count', value: '0' },
      }),
    ).toEqual([
      { inventory_item_id: itemA, counted_quantity: 3 },
      { inventory_item_id: itemB, keep_recorded: true },
      { inventory_item_id: itemC, counted_quantity: 0 },
    ]);
  });

  it('builds nothing while a row is blank or not a whole number', () => {
    expect(buildCommitLines(items, { [itemA]: { kind: 'count', value: '3' } })).toBeNull();
    expect(
      buildCommitLines(items, {
        [itemA]: { kind: 'count', value: '3' },
        [itemB]: { kind: 'keep' },
        [itemC]: { kind: 'count', value: '-1' },
      }),
    ).toBeNull();
    expect(
      buildCommitLines(items, {
        [itemA]: { kind: 'count', value: '2147483648' },
        [itemB]: { kind: 'keep' },
        [itemC]: { kind: 'keep' },
      }),
    ).toBeNull();
  });
});

describe('timeLeft', () => {
  const expiresAt = '2026-10-21T15:30:00.000Z';
  it('counts down from the server clock, whatever the device clock says', () => {
    // The device clock is an hour behind; only elapsed device time matters.
    const received = Date.parse('2026-10-21T14:00:00.000Z');
    expect(timeLeft(expiresAt, NOW, received, received)).toEqual({
      label: '30:00',
      warn: false,
      expired: false,
    });
    expect(timeLeft(expiresAt, NOW, received, received + 25 * 60_000 + 1_500)).toEqual({
      label: '04:59',
      warn: true,
      expired: false,
    });
  });

  it('warns under five minutes and expires at zero', () => {
    const received = Date.parse(NOW);
    expect(timeLeft(expiresAt, NOW, received, received + 25 * 60_000).warn).toBe(false);
    expect(timeLeft(expiresAt, NOW, received, received + 25 * 60_000 + 1).warn).toBe(true);
    expect(timeLeft(expiresAt, NOW, received, received + 30 * 60_000)).toEqual({
      label: '00:00',
      warn: true,
      expired: true,
    });
    expect(timeLeft(expiresAt, NOW, received, received + 40 * 60_000).label).toBe('00:00');
  });
});

describe('plainStartingStockRefusal', () => {
  it.each([
    ['conflict: stock review expired', 'conflict: ' + STARTING_STOCK_REFUSALS.expired],
    [
      'conflict: camera has not confirmed the pause',
      'conflict: ' + STARTING_STOCK_REFUSALS.pauseUnconfirmed,
    ],
    ['conflict: stock changed; count again', 'conflict: ' + STARTING_STOCK_REFUSALS.stockChanged],
    ['conflict: camera changed; count again', 'conflict: ' + STARTING_STOCK_REFUSALS.cameraChanged],
    [
      'conflict: watched area changed; count again',
      'conflict: ' + STARTING_STOCK_REFUSALS.cameraChanged,
    ],
    [
      'invalid: confirm every current item once',
      'invalid: ' + STARTING_STOCK_REFUSALS.itemsChanged,
    ],
    ['invalid: count at least one item', 'invalid: ' + STARTING_STOCK_REFUSALS.countOne],
    ['conflict: review pending movements first', 'conflict: ' + STARTING_STOCK_REFUSALS.waiting],
    ['conflict: put this camera in a room first', "conflict: This camera isn't in a room yet."],
    [
      'conflict: camera is not linked to a camera computer',
      "conflict: This camera isn't linked to a camera computer.",
    ],
    [
      'conflict: camera is not set up for monitoring',
      'conflict: Finish setting up this camera before counting.',
    ],
    [
      'conflict: choose the watched area first',
      'conflict: Draw the area the camera watches first.',
    ],
    [
      'conflict: add the products kept in this room first',
      'conflict: Add the products kept in this room first.',
    ],
    [
      'conflict: this room has more than 500 products',
      'conflict: This room has more than 500 products. Counting here works for rooms with up to 500.',
    ],
  ])('rewrites %s and keeps its prefix', (raw, plain) => {
    expect(plainStartingStockRefusal(raw)).toBe(plain);
    expect(plainStartingStockRefusal(`  ${raw.toUpperCase()} `)).toBe(plain);
  });

  it('passes unknown messages through unchanged', () => {
    expect(plainStartingStockRefusal('not found: stock review')).toBe('not found: stock review');
    expect(plainStartingStockRefusal('boom')).toBe('boom');
    expect(plainStartingStockRefusal(undefined)).toBe('');
  });

  it('lets the page recognise each refusal sentence it is shown', () => {
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.expired)).toBe('expired');
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.pauseUnconfirmed)).toBe(
      'pause_unconfirmed',
    );
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.stockChanged)).toBe('changed');
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.cameraChanged)).toBe('changed');
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.itemsChanged)).toBe('changed');
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.waiting)).toBe('waiting');
    expect(startingStockRefusalKind('Draw the area the camera watches first.')).toBe('blocked');
    expect(startingStockRefusalKind(STARTING_STOCK_REFUSALS.countOne)).toBeNull();
    expect(startingStockRefusalKind('Something else')).toBeNull();
  });
});

describe('ticket and receipt schemas', () => {
  it('parses a ticket with the effective unit inputs', () => {
    const ticket = startingStockTicketSchema.parse({
      ticket_id: readingA,
      room_id: roomId,
      room_name: 'Pantry',
      expires_at: '2026-10-21T15:30:00.123456+00:00',
      server_now: '2026-10-21T15:00:00.123456+00:00',
      paused_camera_ids: [cameraId],
      closed_readings: 2,
      items: [
        {
          inventory_item_id: itemA,
          display_name: 'Soap',
          unit: null,
          canonical_unit: 'bottle',
          quantity_on_hand: 4,
        },
      ],
    });
    expect(ticket.items[0]!.canonical_unit).toBe('bottle');
  });

  it('parses a fresh and a replayed receipt', () => {
    const receipt = {
      room_id: roomId,
      request_id: 'camera-stock:x',
      line_count: 2,
      applied: [],
      commit_id: readingB,
      ticket_id: readingA,
      replayed: false,
      kept_count: 1,
      closed_readings: 0,
      paused_camera_ids: [cameraId],
      pause_unconfirmed: false,
    };
    expect(startingStockReceiptSchema.parse(receipt).kept_count).toBe(1);
    expect(startingStockReceiptSchema.parse({ ...receipt, replayed: true }).replayed).toBe(true);
  });
});

describe('parseStoredDraft', () => {
  it('restores a saved draft', () => {
    const draft = {
      [itemA]: { kind: 'count', value: '3' },
      [itemB]: { kind: 'keep' },
      [itemC]: { kind: 'keep', typed: '2' },
    };
    expect(parseStoredDraft(JSON.stringify(draft))).toEqual(draft);
  });

  it('drops anything it does not recognise', () => {
    expect(parseStoredDraft(null)).toEqual({});
    expect(parseStoredDraft('not json')).toEqual({});
    expect(parseStoredDraft('[1,2]')).toEqual({});
    expect(parseStoredDraft('"text"')).toEqual({});
    expect(parseStoredDraft(JSON.stringify({ [itemA]: { kind: 'guess', value: 3 } }))).toEqual({});
  });

  it('keeps every readable entry when one is not', () => {
    expect(
      parseStoredDraft(
        JSON.stringify({
          [itemA]: { kind: 'count', value: '3' },
          [itemB]: { kind: 'count', value: '1'.repeat(40) },
          [itemC]: { kind: 'keep' },
        }),
      ),
    ).toEqual({ [itemA]: { kind: 'count', value: '3' }, [itemC]: { kind: 'keep' } });
  });
});

describe('startingStockSavedSchema', () => {
  it('parses the save answer with any cameras that did not start again', () => {
    const saved = startingStockSavedSchema.parse({
      receipt: {
        ticket_id: readingA,
        replayed: false,
        kept_count: 0,
        closed_readings: 1,
        paused_camera_ids: [cameraId],
        pause_unconfirmed: true,
      },
      resumeFailures: [{ cameraId, message: 'Camera is retired' }],
    });
    expect(saved.resumeFailures).toHaveLength(1);
  });
});

describe('saveHint', () => {
  it('says what still stops the save', () => {
    expect(saveHint({ counted: 1, kept: 0, blank: 1, invalid: 0 })).toBe(
      "1 product still needs a number, or tap Not on the camera's shelf.",
    );
    expect(saveHint({ counted: 1, kept: 0, blank: 3, invalid: 1 })).toBe(
      "3 products still need a number, or tap Not on the camera's shelf.",
    );
    expect(saveHint({ counted: 1, kept: 0, blank: 0, invalid: 2 })).toBe(
      'Fix the 2 numbers marked above: whole numbers, 0 or more.',
    );
    expect(saveHint({ counted: 1, kept: 0, blank: 0, invalid: 1 })).toBe(
      'Fix the number marked above: a whole number, 0 or more.',
    );
    expect(saveHint({ counted: 0, kept: 4, blank: 0, invalid: 0 })).toBe(
      STARTING_STOCK_REFUSALS.countOne,
    );
  });

  it('says nothing when the rows are ready', () => {
    expect(saveHint({ counted: 2, kept: 1, blank: 0, invalid: 0 })).toBeNull();
  });
});

describe('firstUncountedCamera', () => {
  const watching = (id: string, roomId: string | null, state = 'monitoring') => ({
    id,
    state,
    room: roomId === null ? null : { id: roomId },
  });

  it('is the first assigned camera whose room nobody has counted', () => {
    const cameras = [
      watching('unassigned', null),
      watching('still-drawing', 'room-a', 'needs_setup'),
      watching('counted', 'room-b'),
      watching('pantry', 'room-c'),
    ];
    expect(firstUncountedCamera(cameras, new Set(['room-b']))?.id).toBe('pantry');
  });

  it('is null when every watched room is counted, or none is watched', () => {
    expect(firstUncountedCamera([watching('cam', 'room-a')], new Set(['room-a']))).toBeNull();
    expect(firstUncountedCamera([watching('cam', null)], new Set())).toBeNull();
  });
});
