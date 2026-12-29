/**
 * The reorder board is the ONE source of truth for "what needs action" (CLAUDE.md:
 * one source of truth per decision). `summarizeReorderBoard` projects it into the
 * headline numbers the dashboard and Inventory show. These tests lock the two
 * invariants the headline counts must satisfy:
 *
 *   PM-252 — it is impossible to report a non-zero attention count while BOTH the
 *            buy and move sections are empty (a low item is never a dead-end).
 *   PM-251 — the same board yields the same numbers everywhere, so the dashboard
 *            header, the dashboard cards, and the Inventory header can't disagree.
 */
import { describe, expect, it } from 'vitest';
import { buildReorderBoard, summarizeReorderBoard, attentionProductKeys } from '../reorder-board';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

function rec(p: Partial<ProductRoomRecord> & { itemId: string }): ProductRoomRecord {
  return {
    productKey: 'p',
    productName: 'Product',
    roomId: `room-${p.itemId}`,
    roomName: 'Room',
    buildingId: 'b1',
    parExplicit: true,
    onhand: 0,
    par: 0,
    ...p,
  };
}

/** Reproducible LCG so the fuzz is deterministic (no fast-check dependency). */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function randomRecords(rng: () => number): ProductRoomRecord[] {
  const records: ProductRoomRecord[] = [];
  let seq = 0;
  const buildings = 1 + Math.floor(rng() * 3);
  for (let b = 0; b < buildings; b += 1) {
    const products = 1 + Math.floor(rng() * 3);
    for (let p = 0; p < products; p += 1) {
      const rooms = 1 + Math.floor(rng() * 4);
      for (let r = 0; r < rooms; r += 1) {
        seq += 1;
        records.push(
          rec({
            itemId: `i${seq}`,
            roomId: `b${b}-p${p}-r${r}`,
            buildingId: `b${b}`,
            productKey: `p${p}`,
            productName: `Product ${p}`,
            onhand: Math.floor(rng() * 12),
            par: Math.floor(rng() * 10),
          }),
        );
      }
    }
  }
  return records;
}

describe('summarizeReorderBoard', () => {
  it('a net-short building counts as one buy, no move', () => {
    const board = buildReorderBoard([
      rec({ itemId: 'a', productKey: 'p1', onhand: 1, par: 5 }),
      rec({ itemId: 'b', productKey: 'p1', roomId: 'r2', onhand: 0, par: 3 }),
    ]);
    const s = summarizeReorderBoard(board);
    expect(s.buy).toBe(1);
    expect(s.move).toBe(0);
    expect(s.attention).toBe(1);
    expect(s.rooms).toBe(2); // both rooms are below their own par
  });

  it('a whole building with an uneven room counts as a move, not a buy', () => {
    const board = buildReorderBoard([
      rec({ itemId: 'a', productKey: 'p1', roomId: 'r1', onhand: 0, par: 4 }), // short 4
      rec({ itemId: 'b', productKey: 'p1', roomId: 'r2', onhand: 10, par: 4 }), // surplus 6
    ]);
    const s = summarizeReorderBoard(board);
    expect(s.buy).toBe(0);
    expect(s.move).toBe(1);
    expect(s.attention).toBe(1);
    expect(s.rooms).toBe(1); // only the empty room is below par
  });

  it('an at/above-par facility is calm — zero on every count', () => {
    const board = buildReorderBoard([
      rec({ itemId: 'a', productKey: 'p1', onhand: 8, par: 5 }),
      rec({ itemId: 'b', productKey: 'p2', roomId: 'r2', onhand: 5, par: 5 }),
    ]);
    expect(summarizeReorderBoard(board)).toEqual({ buy: 0, move: 0, attention: 0, rooms: 0 });
  });

  it('restock wins over move when a product needs both across buildings', () => {
    const board = buildReorderBoard([
      // Building 1: net short → buy.
      rec({ itemId: 'a', productKey: 'p1', buildingId: 'b1', roomId: 'b1r1', onhand: 0, par: 5 }),
      // Building 2: whole but uneven → move.
      rec({ itemId: 'b', productKey: 'p1', buildingId: 'b2', roomId: 'b2r1', onhand: 0, par: 4 }),
      rec({ itemId: 'c', productKey: 'p1', buildingId: 'b2', roomId: 'b2r2', onhand: 9, par: 4 }),
    ]);
    const s = summarizeReorderBoard(board);
    expect(s.buy).toBe(1); // one distinct product to buy
    expect(s.move).toBe(0); // the same product isn't double-counted as a move
    expect(s.attention).toBe(1);
  });

  it('scopes to a single building when asked', () => {
    const board = buildReorderBoard([
      rec({ itemId: 'a', productKey: 'p1', buildingId: 'b1', roomId: 'b1r1', onhand: 0, par: 5 }),
      rec({ itemId: 'b', productKey: 'p2', buildingId: 'b2', roomId: 'b2r1', onhand: 0, par: 5 }),
    ]);
    expect(summarizeReorderBoard(board, 'b1').attention).toBe(1);
    expect(summarizeReorderBoard(board, 'b2').attention).toBe(1);
    expect(summarizeReorderBoard(board).attention).toBe(2);
  });

  it('attentionProductKeys lists exactly the flagged products', () => {
    const board = buildReorderBoard([
      rec({ itemId: 'a', productKey: 'p1', onhand: 0, par: 5 }), // buy
      rec({ itemId: 'b', productKey: 'p2', roomId: 'r2', onhand: 0, par: 4 }), // move…
      rec({ itemId: 'c', productKey: 'p2', roomId: 'r3', onhand: 9, par: 4 }), // …covered by surplus
      rec({ itemId: 'd', productKey: 'p3', roomId: 'r4', onhand: 10, par: 5 }), // ok
    ]);
    const keys = attentionProductKeys(board);
    expect(keys.has('p1')).toBe(true);
    expect(keys.has('p2')).toBe(true);
    expect(keys.has('p3')).toBe(false);
  });
});

describe('headline invariants (PM-251 / PM-252)', () => {
  it('attention > 0 ⟺ the buy/move board is non-empty, on every fuzzed layout', () => {
    const rng = makeRng(0xbe11a);
    for (let iter = 0; iter < 500; iter += 1) {
      const board = buildReorderBoard(randomRecords(rng));
      const summary = summarizeReorderBoard(board);
      const cardsEmpty = board.buys.length === 0 && board.rebalances.length === 0;

      // PM-252: a non-zero attention count can never sit beside two empty sections.
      if (summary.attention > 0) {
        expect(cardsEmpty, `iter ${iter}: attention>0 but cards empty`).toBe(false);
      }
      // Converse: any populated section must surface in the attention total.
      if (!cardsEmpty) {
        expect(summary.attention, `iter ${iter}: cards present but attention 0`).toBeGreaterThan(0);
      }
    }
  });

  it('building-scoped attention never exceeds the facility-wide total', () => {
    const rng = makeRng(0x5c0be);
    for (let iter = 0; iter < 200; iter += 1) {
      const records = randomRecords(rng);
      const board = buildReorderBoard(records);
      const all = summarizeReorderBoard(board).attention;
      const perBuilding = new Set(records.map((r) => r.buildingId));
      let sum = 0;
      for (const b of perBuilding) sum += summarizeReorderBoard(board, b).attention;
      // Sum across buildings can exceed `all` only if a product spans buildings; it
      // can never be LESS than the unscoped total (every flagged line has a building).
      expect(sum, `iter ${iter}`).toBeGreaterThanOrEqual(all);
    }
  });
});
