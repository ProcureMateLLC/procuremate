import { describe, it, expect } from 'vitest';
import {
  decideReorder,
  decideAllReorders,
  buildItemVerdicts,
  combineVerdicts,
  planRebalance,
  planCrossBuildingSourcing,
  phraseDecision,
  shortRoomCount,
  type RoomStock,
  type RoomBreakdown,
  type ProductRoomRecord,
} from '../reorder-engine';

const room = (roomId: string, roomName: string, onhand: number, par: number): RoomStock => ({
  roomId,
  roomName,
  onhand,
  par,
});

describe('decideReorder', () => {
  it('buys when the location is net short, sized to bring it back to whole', () => {
    // supply 4/10, med 3/8 → onhand 7, par 18, short 11.
    const d = decideReorder('gloves', [
      room('a', 'Supply room', 4, 10),
      room('b', 'Med room', 3, 8),
    ]);
    expect(d.action).toBe('buy');
    if (d.action !== 'buy') throw new Error('unreachable');
    expect(d.locOnhand).toBe(7);
    expect(d.locPar).toBe(18);
    expect(d.buyQty).toBe(11);
  });

  it('does NOT buy when sibling surplus covers a short room — it proposes a move', () => {
    // central 18/10 (surplus 8), med 2/8 (short 6) → onhand 20 ≥ par 18 → move.
    const d = decideReorder('gloves', [
      room('a', 'Central supply', 18, 10),
      room('b', 'Med room', 2, 8),
    ]);
    expect(d.action).toBe('move');
    if (d.action !== 'move') throw new Error('unreachable');
    expect(d.moves).toEqual([
      {
        fromRoomId: 'a',
        fromRoomName: 'Central supply',
        toRoomId: 'b',
        toRoomName: 'Med room',
        quantity: 6,
      },
    ]);
  });

  it('is OK when every room is at or above its own par', () => {
    const d = decideReorder('gloves', [room('a', 'Supply', 12, 10), room('b', 'Med', 8, 8)]);
    expect(d.action).toBe('ok');
  });

  it('buys (not moves) when the location is exactly at par but distribution is uneven — wait, that is whole', () => {
    // onhand == par with one short and one surplus → whole → MOVE, never buy.
    const d = decideReorder('gloves', [room('a', 'Supply', 14, 10), room('b', 'Med', 4, 8)]);
    expect(d.action).toBe('move');
  });

  it('buys when total is one below par even with an internal surplus that cannot cover', () => {
    // a 11/10 (surplus 1), b 2/8 (short 6): onhand 13 < par 18 → buy 5.
    const d = decideReorder('gloves', [room('a', 'Supply', 11, 10), room('b', 'Med', 2, 8)]);
    expect(d.action).toBe('buy');
    if (d.action !== 'buy') throw new Error('unreachable');
    expect(d.buyQty).toBe(5);
  });

  it('single room below par always buys (no sibling to rebalance from)', () => {
    const d = decideReorder('gloves', [room('a', 'Supply', 3, 10)]);
    expect(d.action).toBe('buy');
    if (d.action !== 'buy') throw new Error('unreachable');
    expect(d.buyQty).toBe(7);
  });

  it('computes per-room short/surplus in the breakdown', () => {
    const d = decideReorder('gloves', [room('a', 'Supply', 4, 10), room('b', 'Med', 12, 8)]);
    const a = d.rooms.find((r) => r.roomId === 'a');
    const b = d.rooms.find((r) => r.roomId === 'b');
    expect(a).toMatchObject({ short: 6, surplus: 0 });
    expect(b).toMatchObject({ short: 0, surplus: 4 });
  });
});

describe('decideReorder — no-target (par-0) rooms are unmeasured (PM-432)', () => {
  it('never drains a par-0 room as a move donor: a real shortage stays a buy', () => {
    // Storage holds 50 with NO target. Without the guard its whole stock would
    // read as surplus, the location would look "whole" (52 ≥ 10), and the short
    // room would get a move that empties an unmeasured room. Unmeasured ≠ spare.
    const d = decideReorder('gloves', [
      room('short', 'Med room', 2, 10),
      room('unmeasured', 'Storage', 50, 0),
    ]);
    expect(d.action).toBe('buy');
    if (d.action !== 'buy') throw new Error('unreachable');
    expect(d.buyQty).toBe(8);
    // The location totals measure only rooms WITH a target.
    expect(d.locOnhand).toBe(2);
    expect(d.locPar).toBe(10);
  });

  it('reports a par-0 room as neither short nor surplus in the breakdown', () => {
    const d = decideReorder('gloves', [
      room('a', 'Supply', 12, 10),
      room('unmeasured', 'Storage', 50, 0),
      room('empty-unmeasured', 'Closet', 0, 0),
    ]);
    expect(d.action).toBe('ok');
    expect(d.rooms.find((r) => r.roomId === 'unmeasured')).toMatchObject({
      short: 0,
      surplus: 0,
    });
    expect(d.rooms.find((r) => r.roomId === 'empty-unmeasured')).toMatchObject({
      short: 0,
      surplus: 0,
    });
  });

  it('a location whose every room is par-0 is ok at any quantity, even empty', () => {
    const d = decideReorder('gloves', [room('a', 'Supply', 0, 0), room('b', 'Med', 0, 0)]);
    expect(d.action).toBe('ok');
  });

  it('still proposes a move between MEASURED rooms alongside a par-0 bystander', () => {
    // central 18/10 covers med 2/8; the unmeasured room neither gives nor takes.
    const d = decideReorder('gloves', [
      room('a', 'Central supply', 18, 10),
      room('b', 'Med room', 2, 8),
      room('c', 'Storage', 40, 0),
    ]);
    expect(d.action).toBe('move');
    if (d.action !== 'move') throw new Error('unreachable');
    expect(d.moves).toEqual([
      {
        fromRoomId: 'a',
        fromRoomName: 'Central supply',
        toRoomId: 'b',
        toRoomName: 'Med room',
        quantity: 6,
      },
    ]);
  });
});

describe('planRebalance', () => {
  const bd = (roomId: string, roomName: string, onhand: number, par: number): RoomBreakdown => ({
    roomId,
    roomName,
    onhand,
    par,
    short: Math.max(0, par - onhand),
    surplus: Math.max(0, onhand - par),
  });

  it('pulls from the highest-surplus sibling first', () => {
    // small surplus 2, big surplus 9, taker needs 6 → all 6 come from big.
    const moves = planRebalance([
      bd('small', 'Small', 7, 5),
      bd('big', 'Big', 19, 10),
      bd('need', 'Need', 0, 6),
    ]);
    expect(moves).toEqual([
      { fromRoomId: 'big', fromRoomName: 'Big', toRoomId: 'need', toRoomName: 'Need', quantity: 6 },
    ]);
  });

  it('serves the largest-short room first', () => {
    // Taker ORDER was unpinned: `planRebalance` sorts takers `b.need - a.need`,
    // but every existing case either had one taker or two with EQUAL need, so
    // the sort was a no-op and inverting it passed the whole suite.
    //
    // Ordering is only observable when it changes the giver→taker PAIRING, so
    // this needs two givers of different sizes and two takers of different
    // needs — with total surplus still ≥ total short, since `planRebalance` is
    // documented as valid only under that precondition (the engine guarantees
    // it before calling). Surplus 8+4 = 12, short 9+3 = 12.
    //
    // Largest-short-first: Big(9) is served before Small(3), so G1's whole 8
    // goes to Big, G2 tops Big up by 1, and G2's remaining 3 covers Small.
    // Smallest-first would instead pay Small out of G1 and split Big across
    // both givers — a different array, so this fails if the sort flips.
    const moves = planRebalance([
      bd('g1', 'G1', 18, 10), // surplus 8
      bd('g2', 'G2', 14, 10), // surplus 4
      bd('small', 'Small', 7, 10), // short 3
      bd('big', 'Big', 1, 10), // short 9
    ]);
    expect(moves).toEqual([
      { fromRoomId: 'g1', fromRoomName: 'G1', toRoomId: 'big', toRoomName: 'Big', quantity: 8 },
      { fromRoomId: 'g2', fromRoomName: 'G2', toRoomId: 'big', toRoomName: 'Big', quantity: 1 },
      { fromRoomId: 'g2', fromRoomName: 'G2', toRoomId: 'small', toRoomName: 'Small', quantity: 3 },
    ]);
  });

  it('splits a taker across multiple givers when one is not enough', () => {
    const moves = planRebalance([
      bd('g1', 'G1', 14, 10), // surplus 4
      bd('g2', 'G2', 13, 10), // surplus 3
      bd('t', 'T', 1, 8), // short 7
    ]);
    // 7 needed: 4 from G1 (bigger), then 3 from G2.
    expect(moves).toEqual([
      { fromRoomId: 'g1', fromRoomName: 'G1', toRoomId: 't', toRoomName: 'T', quantity: 4 },
      { fromRoomId: 'g2', fromRoomName: 'G2', toRoomId: 't', toRoomName: 'T', quantity: 3 },
    ]);
  });

  it('fully covers all short rooms when total surplus ≥ total short', () => {
    const rooms = [bd('g', 'Giver', 30, 10), bd('t1', 'T1', 2, 8), bd('t2', 'T2', 4, 10)];
    const moves = planRebalance(rooms);
    const received = new Map<string, number>();
    for (const m of moves) received.set(m.toRoomId, (received.get(m.toRoomId) ?? 0) + m.quantity);
    expect(received.get('t1')).toBe(6);
    expect(received.get('t2')).toBe(6);
  });

  it('returns no moves when nothing is short', () => {
    expect(planRebalance([bd('a', 'A', 12, 10)])).toEqual([]);
  });
});

describe('phraseDecision', () => {
  it('frames a buy with the shortfall, room count, and order qty', () => {
    const d = decideReorder('Nitrile gloves', [
      room('a', 'Supply', 4, 10),
      room('b', 'Med', 3, 8),
      room('c', 'ER', 0, 22),
    ]);
    const msg = phraseDecision(d, 'Nitrile gloves', 'Main building');
    expect(msg).toContain('Main building is 33 below its target level across 3 rooms');
    expect(msg).toContain('Ordering 33 Nitrile gloves');
  });

  it('frames a move as "not buying — move N from X to Y"', () => {
    const d = decideReorder('gloves', [
      room('a', 'Central supply', 18, 10),
      room('b', 'Med room', 3, 8),
    ]);
    const msg = phraseDecision(d, 'gloves');
    expect(msg).toContain('Not buying gloves');
    expect(msg).toContain('spare in Central supply');
    expect(msg).toContain('Move 5 to Med room');
  });
});

describe('decideAllReorders', () => {
  const rec = (
    buildingId: string,
    productKey: string,
    roomId: string,
    onhand: number,
    par: number,
  ): ProductRoomRecord => ({
    buildingId,
    productKey,
    productName: productKey,
    itemId: `item-${roomId}`,
    roomId,
    roomName: roomId,
    onhand,
    par,
    parExplicit: par > 0,
  });

  it('evaluates each (building, product) group independently', () => {
    const out = decideAllReorders([
      // gloves in building 1: short overall → buy
      rec('b1', 'gloves', 'r1', 2, 10),
      rec('b1', 'gloves', 'r2', 1, 8),
      // gloves in building 2: surplus covers → move
      rec('b2', 'gloves', 'r3', 20, 10),
      rec('b2', 'gloves', 'r4', 2, 8),
      // masks in building 1: at par → ok
      rec('b1', 'masks', 'r1', 10, 10),
    ]);
    const byKey = new Map(out.map((d) => [`${d.buildingId}:${d.productKey}`, d.decision.action]));
    expect(byKey.get('b1:gloves')).toBe('buy');
    expect(byKey.get('b2:gloves')).toBe('move');
    expect(byKey.get('b1:masks')).toBe('ok');
  });

  it('does not pull surplus across buildings', () => {
    // building 2 has tons of surplus, but building 1 is short on its own → still buys.
    const out = decideAllReorders([
      rec('b1', 'gloves', 'r1', 1, 10),
      rec('b2', 'gloves', 'r2', 99, 10),
    ]);
    const b1 = out.find((d) => d.buildingId === 'b1');
    expect(b1?.decision.action).toBe('buy');
  });
});

describe('buildItemVerdicts', () => {
  const rec = (
    buildingId: string,
    productKey: string,
    roomId: string,
    onhand: number,
    par: number,
  ): ProductRoomRecord => ({
    buildingId,
    productKey,
    productName: productKey,
    itemId: `item-${roomId}`,
    roomId,
    roomName: roomId,
    onhand,
    par,
    parExplicit: par > 0,
  });

  it('treats a par of 0 as "no par here" — such a room is never short', () => {
    // `buildItemVerdicts` gates on `r.par > 0 && r.onhand < r.par`, so a room
    // with par 0 can never be short no matter how empty it is.
    //
    // Since PM-432 this IS the whole product rule, not just the engine's edge
    // case: `effectivePar` (lib/buy/reorder-board-load.ts) emits par 0 for a
    // null/0 reorder_point — "no target here" — so par-0 records are the normal
    // shape of every unset item, unmeasured at any quantity. (PM-160's assumed
    // threshold of 5 is gone.)
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'empty-no-par', 0, 0), // empty, but no par → not short
      rec('b1', 'gloves', 'stocked', 12, 10), // surplus 2
    ]);
    expect(v.get('item-empty-no-par')).toBe('ok');
    expect(v.get('item-stocked')).toBe('ok');
  });

  it('keeps a par-0 room ok even when its on-hand has gone NEGATIVE', () => {
    // The `r.par > 0` half of that guard is only load-bearing here. For any
    // non-negative on-hand it is redundant — with par 0, `onhand < par` is
    // already false — so the test above passes with or without it, and deleting
    // it changes nothing the rest of the suite can see. Verified by mutation:
    // dropping `r.par > 0 &&` left all 3157 tests green.
    //
    // Negative on-hand is not hypothetical. PM-360 (#408) fixed concurrent
    // room-QR takes driving stock below zero, and the floor that prevents it
    // lives in the RPC, not here. If a negative ever reaches the engine again,
    // a room the user never set a par for must not start demanding a purchase.
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'went-negative', -3, 0),
      rec('b1', 'gloves', 'stocked', 12, 10),
    ]);

    expect(v.get('item-went-negative')).toBe('ok');
  });

  it('calls a measured shortage restock — a par-0 sibling hoard is not cover (PM-432)', () => {
    // The unmeasured room's 50 units must not make the building look "whole"
    // and downgrade a real buy into a move that would drain that room.
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'short', 2, 10),
      rec('b1', 'gloves', 'unmeasured', 50, 0),
    ]);
    expect(v.get('item-short')).toBe('restock');
    expect(v.get('item-unmeasured')).toBe('ok');
  });

  it('tags below-par rooms as restock when the building is net short', () => {
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'r1', 2, 10), // short
      rec('b1', 'gloves', 'r2', 1, 8), // short
    ]);
    expect(v.get('item-r1')).toBe('restock');
    expect(v.get('item-r2')).toBe('restock');
  });

  it('tags a below-par room as move when a sibling surplus covers it (building whole)', () => {
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'r1', 20, 10), // surplus
      rec('b1', 'gloves', 'r2', 2, 8), // short, coverable internally
    ]);
    expect(v.get('item-r1')).toBe('ok'); // the giver is not itself a problem
    expect(v.get('item-r2')).toBe('move');
  });

  it('tags everything ok when every room is at or above par', () => {
    const v = buildItemVerdicts([
      rec('b1', 'masks', 'r1', 10, 10),
      rec('b1', 'masks', 'r2', 12, 8),
    ]);
    expect(v.get('item-r1')).toBe('ok');
    expect(v.get('item-r2')).toBe('ok');
  });

  it('does not borrow surplus across buildings — a short building still restocks', () => {
    const v = buildItemVerdicts([
      rec('b1', 'gloves', 'r1', 1, 10), // short, building 1 net short
      rec('b2', 'gloves', 'r2', 99, 10), // surplus in another building
    ]);
    expect(v.get('item-r1')).toBe('restock');
    expect(v.get('item-r2')).toBe('ok');
  });

  it('agrees with decideReorder: a room is only "move" when the building action is move', () => {
    const records = [rec('b1', 'gloves', 'r1', 20, 10), rec('b1', 'gloves', 'r2', 2, 8)];
    const action = decideAllReorders(records)[0]!.decision.action;
    const v = buildItemVerdicts(records);
    const anyMove = [...v.values()].includes('move');
    expect(anyMove).toBe(action === 'move');
  });
});

describe('combineVerdicts', () => {
  it('is ok when every member is ok', () => {
    expect(combineVerdicts(['ok', 'ok'])).toBe('ok');
  });

  it('is ok for an empty set', () => {
    expect(combineVerdicts([])).toBe('ok');
  });

  it('prefers restock — any member that must be purchased wins', () => {
    expect(combineVerdicts(['move', 'restock', 'ok'])).toBe('restock');
  });

  it('is move when a member needs a transfer but none needs purchasing', () => {
    expect(combineVerdicts(['ok', 'move'])).toBe('move');
  });
});

describe('planCrossBuildingSourcing', () => {
  const pr = (
    buildingId: string,
    productKey: string,
    roomId: string,
    onhand: number,
    par: number,
    buildingName?: string,
  ): ProductRoomRecord => ({
    buildingId,
    buildingName,
    productKey,
    productName: productKey,
    itemId: `item-${buildingId}-${roomId}`,
    roomId,
    roomName: `${roomId} room`,
    onhand,
    par,
    parExplicit: par > 0,
  });

  it('lists a room in another building when it has net surplus for the buy product', () => {
    const records = [
      // b1 is short → buy.
      pr('b1', 'gloves', 'r1', 2, 10),
      // b2 has surplus.
      pr('b2', 'gloves', 'r2', 20, 10, 'North'),
    ];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 8 }];

    const out = planCrossBuildingSourcing(records, buys);
    const sourcing = out.get('b1 gloves');
    expect(sourcing).toBeDefined();
    expect(sourcing!.sources).toEqual([
      {
        fromBuildingId: 'b2',
        fromBuildingName: 'North',
        fromRoomId: 'r2',
        fromRoomName: 'r2 room',
        fromItemId: 'item-b2-r2',
        available: 10, // 20 on-hand − 10 par
      },
    ]);
    expect(sourcing!.coverableByMove).toBe(8); // min(buyQty 8, surplus 10)
  });

  it('excludes a candidate building that is itself net short for the product', () => {
    const records = [
      pr('b1', 'gloves', 'r1', 2, 10),
      // b2 has one over-par room but is net short overall → must NOT be a source.
      pr('b2', 'gloves', 'r2', 12, 10), // surplus 2
      pr('b2', 'gloves', 'r3', 0, 8), // short 8 → b2 net short by 6
    ];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 8 }];

    const out = planCrossBuildingSourcing(records, buys);
    expect(out.get('b1 gloves')!.sources).toEqual([]);
    expect(out.get('b1 gloves')!.coverableByMove).toBe(0);
  });

  it('offers only the building net surplus, not a single room raw over-par amount', () => {
    const records = [
      pr('b1', 'gloves', 'r1', 0, 10),
      // b2: r2 over par by 10, r3 short 3 → net surplus 7, attributed to r2.
      pr('b2', 'gloves', 'r2', 20, 10),
      pr('b2', 'gloves', 'r3', 5, 8),
    ];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 10 }];

    const sourcing = planCrossBuildingSourcing(records, buys).get('b1 gloves')!;
    expect(sourcing.sources).toHaveLength(1);
    expect(sourcing.sources[0]!.available).toBe(7);
    expect(sourcing.coverableByMove).toBe(7); // min(10, 7)
  });

  it('never offers a no-target (par-0) room as a cross-building source (PM-432)', () => {
    const records = [
      pr('b1', 'gloves', 'r1', 2, 10),
      // b2's only stock sits in an UNMEASURED room: 50 on hand, no target. That
      // is not net surplus — draining it would empty a room nobody sized.
      pr('b2', 'gloves', 'r2', 50, 0, 'North'),
      // b3 mixes one measured surplus room with an unmeasured hoard: only the
      // measured surplus (12 − 10 = 2) is offered.
      pr('b3', 'gloves', 'r3', 12, 10, 'South'),
      pr('b3', 'gloves', 'r4', 40, 0, 'South'),
    ];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 8 }];

    const sourcing = planCrossBuildingSourcing(records, buys).get('b1 gloves')!;
    expect(sourcing.sources).toEqual([
      {
        fromBuildingId: 'b3',
        fromBuildingName: 'South',
        fromRoomId: 'r3',
        fromRoomName: 'r3 room',
        fromItemId: 'item-b3-r3',
        available: 2,
      },
    ]);
    expect(sourcing.coverableByMove).toBe(2);
  });

  it('ranks sources by available descending and caps coverableByMove at buyQty', () => {
    const records = [
      pr('b1', 'gloves', 'r1', 0, 20),
      pr('b2', 'gloves', 'r2', 13, 10, 'Small'), // surplus 3
      pr('b3', 'gloves', 'r3', 25, 10, 'Big'), // surplus 15
    ];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 5 }];

    const sourcing = planCrossBuildingSourcing(records, buys).get('b1 gloves')!;
    expect(sourcing.sources.map((s) => s.available)).toEqual([15, 3]);
    expect(sourcing.coverableByMove).toBe(5); // min(buyQty 5, 18 surplus)
  });

  it('returns an empty sourcing entry when no other building has surplus', () => {
    const records = [pr('b1', 'gloves', 'r1', 2, 10), pr('b2', 'masks', 'r2', 99, 10)];
    const buys = [{ buildingId: 'b1', productKey: 'gloves', buyQty: 8 }];

    const sourcing = planCrossBuildingSourcing(records, buys).get('b1 gloves')!;
    expect(sourcing.sources).toEqual([]);
    expect(sourcing.coverableByMove).toBe(0);
  });

  it('excludes unresolved buildings as both transfer targets and sources', () => {
    const unresolvedSource = {
      ...pr('unknown-source', 'gloves', 'r2', 20, 10),
      buildingResolved: false as const,
    };
    const resolvedTarget = pr('b1', 'gloves', 'r1', 2, 10);

    const sourcedForResolved = planCrossBuildingSourcing(
      [resolvedTarget, unresolvedSource],
      [{ buildingId: 'b1', productKey: 'gloves', buyQty: 8 }],
    ).get('b1 gloves');
    expect(sourcedForResolved).toEqual({ sources: [], coverableByMove: 0 });

    const unresolvedTarget = {
      ...pr('unknown-target', 'gloves', 'r3', 2, 10),
      buildingResolved: false as const,
    };
    const resolvedSource = pr('b2', 'gloves', 'r4', 20, 10);
    const sourcedForUnresolved = planCrossBuildingSourcing(
      [unresolvedTarget, resolvedSource],
      [{ buildingId: 'unknown-target', productKey: 'gloves', buyQty: 8 }],
    ).get('unknown-target gloves');
    expect(sourcedForUnresolved).toEqual({ sources: [], coverableByMove: 0 });
  });
});

describe('shortRoomCount', () => {
  it('counts only rooms below their own par', () => {
    const d = decideReorder('x', [
      room('a', 'A', 4, 10),
      room('b', 'B', 12, 8),
      room('c', 'C', 1, 5),
    ]);
    expect(shortRoomCount(d)).toBe(2);
  });
});

// ── Characterization tests (foundations audit, Wave 3) ─────────────────────
// The reorder engine is the code CLAUDE.md calls "the heart of the product" and
// the code a change is most likely to break silently. Branch coverage was 72.6%;
// these pin the money-affecting branches that had none, chosen by reading the
// uncovered lines rather than by chasing a number.

const rec = (
  buildingId: string,
  roomId: string,
  roomName: string,
  onhand: number,
  par: number,
): ProductRoomRecord => ({
  buildingId,
  roomId,
  roomName,
  onhand,
  par,
  parExplicit: par > 0,
  productKey: 'gloves',
  productName: 'Gloves',
  itemId: `item-${roomId}`,
});

describe('planCrossBuildingSourcing — a peer donates its NET surplus, not its gross', () => {
  it('stops attributing once the building net surplus is exhausted', () => {
    // Peer building B holds +5 and +3 over par in two rooms, but a third room is
    // 6 UNDER par, so the building's net surplus is only 2. It must offer 2, not
    // 8 — donating the gross would strip a room that is already short and turn
    // one building's shortage into two. This is the branch that enforces it.
    const records: ProductRoomRecord[] = [
      rec('bldg-a', 'a1', 'A Supply', 0, 10), // the short building
      rec('bldg-b', 'b1', 'B Big', 10, 5), // +5
      rec('bldg-b', 'b2', 'B Small', 8, 5), // +3
      rec('bldg-b', 'b3', 'B Short', 0, 6), // -6  → net surplus 2
    ];

    const out = planCrossBuildingSourcing(records, [
      { buildingId: 'bldg-a', productKey: 'gloves', buyQty: 10 },
    ]);

    const sourcing = out.get('bldg-a gloves');
    const offered = (sourcing?.sources ?? []).reduce((n, s) => n + s.available, 0);
    expect(offered).toBe(2);
    // And the headline figure the Buy board shows must agree.
    expect(sourcing?.coverableByMove).toBe(2);
  });

  it('attributes the whole net surplus when no sibling room is short', () => {
    // Control for the test above: with nothing under par, net === gross, so the
    // early break must NOT fire and both rooms contribute.
    const records: ProductRoomRecord[] = [
      rec('bldg-a', 'a1', 'A Supply', 0, 10),
      rec('bldg-b', 'b1', 'B Big', 10, 5), // +5
      rec('bldg-b', 'b2', 'B Small', 8, 5), // +3
    ];

    const out = planCrossBuildingSourcing(records, [
      { buildingId: 'bldg-a', productKey: 'gloves', buyQty: 10 },
    ]);

    const offered = (out.get('bldg-a gloves')?.sources ?? []).reduce((n, s) => n + s.available, 0);
    expect(offered).toBe(8);
  });
});

describe('phraseDecision — move copy pluralises correctly', () => {
  it('says "move" for exactly one additional move', () => {
    // 2 moves total → "(+1 more move)".
    const d = decideReorder('gloves', [
      room('s', 'Surplus', 20, 4),
      room('t1', 'Taker one', 0, 5),
      room('t2', 'Taker two', 0, 3),
    ]);

    expect(d.action).toBe('move');
    expect(phraseDecision(d, 'Gloves', 'Main')).toContain('more move)');
  });

  it('says "moves" for two or more additional moves', () => {
    // 3 moves total → "(+2 more moves)". A one-character branch that renders
    // straight into user-facing copy on the dashboard and Buy board.
    const d = decideReorder('gloves', [
      room('s', 'Surplus', 30, 4),
      room('t1', 'Taker one', 0, 5),
      room('t2', 'Taker two', 0, 4),
      room('t3', 'Taker three', 0, 3),
    ]);

    expect(d.action).toBe('move');
    expect(phraseDecision(d, 'Gloves', 'Main')).toContain('more moves)');
  });
});
