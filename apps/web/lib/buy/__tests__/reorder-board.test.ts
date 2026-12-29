import { describe, it, expect } from 'vitest';
import { buildReorderBoard, planPutaway } from '../reorder-board';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

const rec = (
  productKey: string,
  buildingId: string,
  roomName: string,
  onhand: number,
  par: number,
): ProductRoomRecord => ({
  productKey,
  productName: productKey,
  itemId: `item-${buildingId}-${roomName}`,
  buildingId,
  roomId: `${buildingId}:${roomName}`,
  roomName,
  onhand,
  par,
  parExplicit: par > 0,
});

describe('buildReorderBoard', () => {
  it('lists a net-short product as a BUY with shortfall + buy qty + room breakdown', () => {
    const { buys, rebalances } = buildReorderBoard([
      rec('gloves', 'b1', 'Supply', 4, 10),
      rec('gloves', 'b1', 'Med', 3, 8),
    ]);
    expect(rebalances).toHaveLength(0);
    expect(buys).toHaveLength(1);
    const line = buys[0]!;
    expect(line).toMatchObject({ buyQty: 11, locOnhand: 7, locPar: 18 });
    expect(line.rooms.map((r) => r.short)).toEqual([6, 5]);
  });

  it('routes a surplus-coverable shortage to a REBALANCE, not a purchase', () => {
    const { buys, rebalances } = buildReorderBoard([
      rec('gloves', 'b1', 'Central', 18, 10),
      rec('gloves', 'b1', 'Med', 2, 8),
    ]);
    expect(buys).toHaveLength(0);
    expect(rebalances).toHaveLength(1);
    expect(rebalances[0]!.moves[0]).toMatchObject({ toRoomName: 'Med', quantity: 6 });
  });

  it('carries the per-room on-hand breakdown on a rebalance line (location context)', () => {
    // Storage Closet has a real (small) par — a par-0 room would be unmeasured
    // and could never be the giver (PM-432).
    const { rebalances } = buildReorderBoard([
      rec('cookies', 'b1', 'Storage Closet', 12, 2),
      rec('cookies', 'b1', 'Break Room', 0, 10),
    ]);
    expect(rebalances).toHaveLength(1);
    const rooms = rebalances[0]!.rooms;
    // Both rooms surface with their live counts so the UI can render
    // "Break Room (0) · Storage Closet (12)".
    expect(rooms.map((r) => [r.roomName, r.onhand])).toEqual(
      expect.arrayContaining([
        ['Break Room', 0],
        ['Storage Closet', 12],
      ]),
    );
    const breakRoom = rooms.find((r) => r.roomName === 'Break Room')!;
    expect(breakRoom.short).toBe(10);
  });

  it('omits products that are at/above par everywhere', () => {
    const board = buildReorderBoard([rec('masks', 'b1', 'Supply', 12, 10)]);
    expect(board.buys).toHaveLength(0);
    expect(board.rebalances).toHaveLength(0);
  });

  it('sorts buys by largest shortfall first', () => {
    const { buys } = buildReorderBoard([
      rec('small', 'b1', 'A', 0, 3),
      rec('big', 'b1', 'B', 0, 40),
    ]);
    expect(buys.map((b) => b.productName)).toEqual(['big', 'small']);
  });

  it('threads roomId onto each room shortfall', () => {
    const { buys } = buildReorderBoard([rec('gloves', 'b1', 'Supply', 4, 10)]);
    expect(buys[0]!.rooms[0]!.roomId).toBe('b1:Supply');
  });

  it('attaches cross-building transfer sources to a buy line', () => {
    const { buys } = buildReorderBoard([
      // b1 short for gloves → buy 8.
      rec('gloves', 'b1', 'Supply', 2, 10),
      // b2 has surplus 10 of gloves.
      rec('gloves', 'b2', 'Store', 20, 10),
    ]);
    const line = buys.find((b) => b.buildingId === 'b1')!;
    expect(line.buyQty).toBe(8);
    expect(line.coverableByMove).toBe(8); // min(8, 10)
    expect(line.sources).toEqual([
      {
        fromBuildingId: 'b2',
        fromBuildingName: null,
        fromRoomId: 'b2:Store',
        fromRoomName: 'Store',
        fromItemId: 'item-b2-Store',
        available: 10,
      },
    ]);
  });

  it('leaves sources empty when no other building has surplus', () => {
    const { buys } = buildReorderBoard([rec('gloves', 'b1', 'Supply', 2, 10)]);
    expect(buys[0]!.sources).toEqual([]);
    expect(buys[0]!.coverableByMove).toBe(0);
  });
});

// Handoff Q3 — "Does a transfer trigger a Buy re-evaluation?"
// Yes: the restock board reads live per-room on-hand (loadReorderBoard) on every
// /buy visit, so a completed drag re-evaluates the board with no extra wiring.
// These cases lock that contract: feeding the post-transfer room counts produces
// the re-evaluated decision.
describe('rebalance-before-buy re-evaluation after a transfer', () => {
  it('clears a rebalance nudge once the suggested internal move is completed', () => {
    // Before: building is whole (20 ≥ 18) but Med is short 6 while Central has
    // surplus → the board nudges a MOVE rather than a purchase.
    const before = buildReorderBoard([
      rec('gloves', 'b1', 'Central', 18, 10),
      rec('gloves', 'b1', 'Med', 2, 8),
    ]);
    expect(before.buys).toHaveLength(0);
    expect(before.rebalances).toHaveLength(1);

    // The user drags 6 gloves Central→Med (exactly the suggested move). The board
    // recomputes from the new per-room counts: every room is now at par → nothing
    // to restock or rebalance.
    const after = buildReorderBoard([
      rec('gloves', 'b1', 'Central', 12, 10), // 18 − 6
      rec('gloves', 'b1', 'Med', 8, 8), // 2 + 6
    ]);
    expect(after.buys).toHaveLength(0);
    expect(after.rebalances).toHaveLength(0);
  });

  it('leaves the BUY quantity invariant under an internal transfer (totals conserved)', () => {
    // Building net short by 11 (7 on hand vs 18 par) → BUY 11. A same-building
    // transfer conserves the total, so the buy quantity can never change; only
    // the per-room shortfall split is re-evaluated.
    const before = buildReorderBoard([
      rec('gloves', 'b1', 'Supply', 4, 10),
      rec('gloves', 'b1', 'Med', 3, 8),
    ]);
    expect(before.buys[0]!.buyQty).toBe(11);
    expect(before.buys[0]!.rooms.map((r) => r.short)).toEqual([6, 5]);

    // Move 3 Med→Supply (Supply 4→7, Med 3→0): still 7 on hand vs 18 par.
    const after = buildReorderBoard([
      rec('gloves', 'b1', 'Supply', 7, 10),
      rec('gloves', 'b1', 'Med', 0, 8),
    ]);
    expect(after.buys).toHaveLength(1);
    expect(after.buys[0]!.buyQty).toBe(11); // unchanged
    expect(after.buys[0]!.rooms.map((r) => r.short)).toEqual([3, 8]); // split re-evaluated
  });
});

describe('planPutaway', () => {
  it('fills the largest shortfall first, capped at each room’s short', () => {
    const plan = planPutaway(
      [
        { roomName: 'A', short: 2 },
        { roomName: 'B', short: 8 },
      ],
      10,
    );
    // 10 units: 8 to B (bigger gap), 2 to A.
    expect(plan).toEqual([
      { roomName: 'B', qty: 8 },
      { roomName: 'A', qty: 2 },
    ]);
  });

  it('stops when the bought quantity runs out (partial coverage)', () => {
    const plan = planPutaway(
      [
        { roomName: 'A', short: 10 },
        { roomName: 'B', short: 10 },
      ],
      6,
    );
    // Only 6 to spread → all to the first (tie broken by name), none left for B.
    expect(plan).toEqual([{ roomName: 'A', qty: 6 }]);
  });

  it('ignores rooms that are not short', () => {
    const plan = planPutaway(
      [
        { roomName: 'A', short: 0 },
        { roomName: 'B', short: 4 },
      ],
      4,
    );
    expect(plan).toEqual([{ roomName: 'B', qty: 4 }]);
  });
});
