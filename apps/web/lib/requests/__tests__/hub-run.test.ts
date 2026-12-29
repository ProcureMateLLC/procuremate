import { describe, it, expect } from 'vitest';
import { buildHubRun, groupHubRunByAsker, type StockRequest } from '../hub-run';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

const HUB = 'hub-room';

const rec = (
  overrides: Partial<ProductRoomRecord> & Pick<ProductRoomRecord, 'roomId' | 'productKey'>,
): ProductRoomRecord => ({
  roomName: overrides.roomId,
  onhand: 0,
  par: 0,
  parExplicit: false,
  itemId: `item-${overrides.roomId}-${overrides.productKey}`,
  productName: overrides.productKey,
  buildingId: 'b1',
  ...overrides,
});

const request = (
  overrides: Partial<StockRequest> & Pick<StockRequest, 'requestId'>,
): StockRequest => ({
  productKey: 'soap',
  productName: 'Soap',
  toRoomId: 'north-supply',
  toRoomName: 'Supply Room',
  toBuildingId: 'north',
  toBuildingName: 'North House',
  quantity: 12,
  requestedBy: 'Maria',
  requestedAt: '2026-07-15T09:00:00.000Z',
  status: 'requested',
  ...overrides,
});

describe('buildHubRun — requests', () => {
  it('turns a request into a line the hub can send, sourced from the hub room', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'r1' })],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40, par: 10 })],
    });

    expect(run.lines).toHaveLength(1);
    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.requestId).toBe('r1');
    expect(line.quantity).toBe(12);
    expect(line.fromItemId).toBe(`item-${HUB}-soap`);
    expect(line.toRoomName).toBe('Supply Room');
    expect(line.requestedBy).toBe('Maria');
    expect(line.shortfall).toBe(0);
  });

  it('carries a freeform ask through as never-coverable, flagged for the approver (PM-366)', () => {
    // A non-catalog ask has a synthetic productKey that matches no hub stock, so the
    // hub can never auto-cover it — it surfaces as a new item to decide on (deny/buy).
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({
          requestId: 'r1',
          productKey: 'freeform:r1',
          productName: 'Elbow crutches',
          isFreeform: true,
        }),
      ],
      // The hub is full of soap, but that's irrelevant to a freeform ask.
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 99, par: 0 })],
    });

    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.isFreeform).toBe(true);
    expect(line.productName).toBe('Elbow crutches');
    expect(line.hubAvailable).toBe(0);
    expect(line.approvable).toBe(false);
    expect(line.fromItemId).toBeNull();
  });

  it('will not part-fill an ask — cover it or buy it', () => {
    // Asked for 12, hub only holds 5. Sending 5 leaves the other 7 as nobody's
    // problem, so a short ask is not approvable at all: it goes to Buy instead.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'r1', quantity: 12 })],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 5, par: 0 })],
    });

    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.quantity).toBe(0);
    expect(line.requestedQuantity).toBe(12);
    expect(line.hubAvailable).toBe(5);
    expect(line.shortfall).toBe(7);
    expect(line.approvable).toBe(false);
  });

  it('keeps a request the hub cannot fill at all, as a zero-quantity line', () => {
    // The ask must never silently vanish — the hub has to see it to act on it.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'r1', quantity: 12 })],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 0, par: 0 })],
    });

    expect(run.lines).toHaveLength(1);
    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.quantity).toBe(0);
    expect(line.shortfall).toBe(12);
    expect(line.approvable).toBe(false);
    expect(line.fromItemId).toBeNull();
  });

  it('reports what the hub can give, so the row can show it without asking again', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'r1', quantity: 12 })],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40, par: 0 })],
    });

    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.hubAvailable).toBe(40);
    expect(line.approvable).toBe(true);
  });

  it('never lets two requests for the same product oversubscribe the hub', () => {
    // 15 on hand, two asks of 12 → the oldest takes 12; the newer one cannot be
    // covered from the 3 left, so it is not approvable rather than part-filled.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'new', requestedAt: '2026-07-15T11:00:00.000Z' }),
        request({ requestId: 'old', requestedAt: '2026-07-15T09:00:00.000Z' }),
      ],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 15, par: 0 })],
    });

    const [first, second] = run.lines;
    if (first?.source !== 'request' || second?.source !== 'request') throw new Error('unreachable');
    expect(first.requestId).toBe('old');
    expect(first.quantity).toBe(12);
    expect(first.approvable).toBe(true);
    expect(second.requestId).toBe('new');
    expect(second.quantity).toBe(0);
    expect(second.hubAvailable).toBe(3);
    expect(second.shortfall).toBe(9);
    expect(second.approvable).toBe(false);
  });

  it('orders requests oldest first — longest wait goes out first', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'b', requestedAt: '2026-07-15T11:00:00.000Z', productKey: 'gloves' }),
        request({ requestId: 'a', requestedAt: '2026-07-15T09:00:00.000Z', productKey: 'soap' }),
      ],
      records: [
        rec({ roomId: HUB, productKey: 'soap', onhand: 40 }),
        rec({ roomId: HUB, productKey: 'gloves', onhand: 40 }),
      ],
    });

    expect(run.lines.map((l) => (l.source === 'request' ? l.requestId : null))).toEqual(['a', 'b']);
  });
});

describe('buildHubRun — stock already promised', () => {
  // Counts settle when the satellite confirms arrival, not when the box leaves.
  // So onhand still counts stock that is approved, packed and gone — and the hub
  // must not be allowed to promise it twice.

  it('does not offer stock that is already approved but not yet gone', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'promised', status: 'approved' }),
        request({ requestId: 'new', requestedAt: '2026-07-15T11:00:00.000Z' }),
      ],
      // 15 on hand, but 12 of them are already spoken for.
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 15, par: 0 })],
    });

    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.requestId).toBe('new');
    expect(line.hubAvailable).toBe(3);
    expect(line.approvable).toBe(false);
  });

  it('does not offer stock that is packed and in transit', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'shipped', status: 'in_transit' }),
        request({ requestId: 'new', requestedAt: '2026-07-15T11:00:00.000Z' }),
      ],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 15, par: 0 })],
    });

    const line = run.lines[0];
    if (line?.source !== 'request') throw new Error('unreachable');
    expect(line.requestId).toBe('new');
    expect(line.hubAvailable).toBe(3);
    expect(line.approvable).toBe(false);
  });

  it('never lets the same box be promised to two people', () => {
    // The bug this guards: 40 on hand, 12 already shipped and unconfirmed. Without
    // deducting the in-flight ask, a second ask for 12 reads as coverable off stock
    // that physically left the building.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'a', status: 'in_transit', quantity: 12 }),
        request({ requestId: 'b', status: 'approved', quantity: 12 }),
        request({ requestId: 'c', quantity: 12, requestedAt: '2026-07-15T12:00:00.000Z' }),
        request({
          requestId: 'd',
          quantity: 12,
          requestedAt: '2026-07-15T13:00:00.000Z',
        }),
      ],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40, par: 0 })],
    });

    // 40 - 12 - 12 = 16 really available → c takes 12, d cannot be covered from 4.
    const [c, d] = run.lines;
    if (c?.source !== 'request' || d?.source !== 'request') throw new Error('unreachable');
    expect(c.requestId).toBe('c');
    expect(c.approvable).toBe(true);
    expect(d.requestId).toBe('d');
    expect(d.hubAvailable).toBe(4);
    expect(d.approvable).toBe(false);
  });

  it('only lists asks still waiting on a decision', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'decided', status: 'approved' }),
        request({ requestId: 'waiting' }),
      ],
      records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40, par: 0 })],
    });

    expect(run.lines.filter((l) => l.source === 'request')).toHaveLength(1);
    // Someone already answered the approved one — it is not still waiting on a person.
    expect(run.waiting).toBe(1);
  });

  it('leaves the hub par-gap moves alone — promised stock is not a par decision', () => {
    // Hub 18/10 (surplus 8), Room 3 2/8 (short 6). The engine still says move 6;
    // an outstanding satellite ask does not get to re-decide that.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'promised', status: 'approved', productKey: 'gloves' })],
      records: [
        rec({ roomId: HUB, productKey: 'soap', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', productKey: 'soap', onhand: 2, par: 8 }),
        rec({ roomId: HUB, productKey: 'gloves', onhand: 40, par: 0 }),
      ],
    });

    const par = run.lines.filter((l) => l.source === 'par');
    expect(par).toHaveLength(1);
    expect(par[0]?.quantity).toBe(6);
  });
});

describe('groupHubRunByAsker', () => {
  it('groups asks by the building doing the asking', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [
        request({ requestId: 'a', toBuildingId: 'north', toBuildingName: 'North House' }),
        request({
          requestId: 'b',
          toBuildingId: 'north',
          toBuildingName: 'North House',
          productKey: 'gloves',
          requestedAt: '2026-07-15T10:00:00.000Z',
        }),
        request({
          requestId: 'c',
          toBuildingId: 'south',
          toBuildingName: 'South Annex',
          toRoomId: 'south-supply',
          requestedAt: '2026-07-15T08:00:00.000Z',
        }),
      ],
      records: [
        rec({ roomId: HUB, productKey: 'soap', onhand: 40 }),
        rec({ roomId: HUB, productKey: 'gloves', onhand: 40 }),
      ],
    });

    const groups = groupHubRunByAsker(run);
    expect(groups).toHaveLength(2);
    // South asked first, so South is waiting longest and leads.
    expect(groups[0]?.label).toBe('South Annex');
    expect(groups[0]?.waiting).toBe(1);
    expect(groups[1]?.label).toBe('North House');
    expect(groups[1]?.waiting).toBe(2);
  });

  it('leads with whoever has waited longest', () => {
    const groups = groupHubRunByAsker(
      buildHubRun({
        hubRoomId: HUB,
        requests: [
          request({
            requestId: 'recent',
            toBuildingId: 'north',
            toBuildingName: 'North House',
            requestedAt: '2026-07-15T11:00:00.000Z',
          }),
          request({
            requestId: 'ancient',
            toBuildingId: 'south',
            toBuildingName: 'South Annex',
            requestedAt: '2026-07-14T06:00:00.000Z',
          }),
        ],
        records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40 })],
      }),
    );

    expect(groups[0]?.label).toBe('South Annex');
    expect(groups[0]?.oldestRequestedAt).toBe('2026-07-14T06:00:00.000Z');
  });

  it('counts how many of a group the hub can actually say yes to', () => {
    const groups = groupHubRunByAsker(
      buildHubRun({
        hubRoomId: HUB,
        requests: [
          request({ requestId: 'coverable', productKey: 'soap' }),
          request({
            requestId: 'short',
            productKey: 'gloves',
            requestedAt: '2026-07-15T10:00:00.000Z',
          }),
        ],
        records: [
          rec({ roomId: HUB, productKey: 'soap', onhand: 40 }),
          rec({ roomId: HUB, productKey: 'gloves', onhand: 1 }),
        ],
      }),
    );

    expect(groups[0]?.waiting).toBe(2);
    expect(groups[0]?.approvableCount).toBe(1);
  });

  it('leaves par-gap moves out — a shelf is not a person waiting', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: HUB, productKey: 'soap', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', productKey: 'soap', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines.some((l) => l.source === 'par')).toBe(true);
    expect(groupHubRunByAsker(run)).toEqual([]);
  });

  it('falls back to the room when a building has no name', () => {
    const groups = groupHubRunByAsker(
      buildHubRun({
        hubRoomId: HUB,
        requests: [request({ requestId: 'a', toBuildingId: undefined, toBuildingName: undefined })],
        records: [rec({ roomId: HUB, productKey: 'soap', onhand: 40 })],
      }),
    );

    expect(groups[0]?.label).toBe('Supply Room');
  });
});

describe('buildHubRun — par gaps', () => {
  it("includes the engine's own moves when the hub room is the giver", () => {
    // Hub 18/10 (surplus 8), Room 3 2/8 (short 6) → building whole → engine moves 6.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'gloves', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines).toHaveLength(1);
    const line = run.lines[0];
    if (line?.source !== 'par') throw new Error('unreachable');
    expect(line.quantity).toBe(6);
    expect(line.toRoomName).toBe('Room 3');
    expect(line.fromItemId).toBe(`item-${HUB}-gloves`);
  });

  it('leaves out moves that come from some other room — this run is what leaves the hub', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: 'annex', roomName: 'Annex', productKey: 'gloves', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines).toEqual([]);
  });

  it('leaves out a building the engine says to buy for, rather than move', () => {
    // Hub 4/10, Room 3 2/8 → net short → engine says buy, so nothing leaves the hub.
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'gloves', onhand: 4, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines).toEqual([]);
  });
});

describe('buildHubRun — the whole run', () => {
  it('puts asks ahead of par gaps — a person waiting beats a number being off', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [request({ requestId: 'r1' })],
      records: [
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'soap', onhand: 40, par: 0 }),
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'gloves', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines.map((l) => l.source)).toEqual(['request', 'par']);
    expect(run.waiting).toBe(1);
  });

  it('is empty when nothing is asked for and every room is at par', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'gloves', onhand: 10, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 8, par: 8 }),
      ],
    });

    expect(run.lines).toEqual([]);
    expect(run.waiting).toBe(0);
  });

  it('counts only people waiting, not par gaps, as waiting', () => {
    const run = buildHubRun({
      hubRoomId: HUB,
      requests: [],
      records: [
        rec({ roomId: HUB, roomName: 'Storage A', productKey: 'gloves', onhand: 18, par: 10 }),
        rec({ roomId: 'room3', roomName: 'Room 3', productKey: 'gloves', onhand: 2, par: 8 }),
      ],
    });

    expect(run.lines).toHaveLength(1);
    expect(run.waiting).toBe(0);
  });
});
