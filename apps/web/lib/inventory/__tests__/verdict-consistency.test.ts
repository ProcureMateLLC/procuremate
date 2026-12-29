/**
 * Cross-surface verdict consistency net.
 *
 * The buy/move/ok call is shown on five surfaces (Buy board, Move tab, dashboard
 * Room/Facility issues, Inventory pill, Locations badge), but it is computed by
 * TWO independent code paths over the same room records:
 *
 *   - the BOARD path  — `decideReorder` / `decideAllReorders` (per building×product)
 *   - the PER-ITEM path — `buildItemVerdicts` (keyed by inventory_items.id)
 *
 * `combineVerdicts` then rolls per-room verdicts up for the cross-location
 * aggregate row, and `boardSeverity` maps a verdict to the colored pill. CLAUDE.md
 * forbids two surfaces disagreeing about the same fact, and the engine doc claims
 * the two paths "can never drift" because they group identically — but nothing
 * asserts it. This suite locks that invariant by fuzzing many random multi-
 * building / multi-room / multi-product layouts and checking the paths agree on
 * every one, so a future edit to either path that breaks alignment fails here.
 */
import { describe, expect, it } from 'vitest';
import {
  buildItemVerdicts,
  combineVerdicts,
  decideAllReorders,
  type ItemVerdict,
  type ProductRoomRecord,
} from '../reorder-engine';
import { boardSeverity } from '@/lib/design/severity';
import { deriveItemStatus } from '../status';

/** A short room record is one with a real par it sits below — the only kind that
 * ever earns a non-ok verdict (mirrors the predicate inside buildItemVerdicts). */
function isShort(r: ProductRoomRecord): boolean {
  return r.par > 0 && r.onhand < r.par;
}

/** The verdict the BOARD path implies for one room, given its building's action. */
function expectedVerdict(action: 'buy' | 'move' | 'ok', short: boolean): ItemVerdict {
  if (!short) return 'ok';
  return action === 'buy' ? 'restock' : action === 'move' ? 'move' : 'ok';
}

/** Deterministic LCG so the fuzz is reproducible (no fast-check dependency). */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Build a random but valid layout: several buildings, each with a few products,
 * each product split across a random number of rooms with small onhand/par. Item
 * ids are globally unique so buildItemVerdicts' Map never collapses two rooms. */
function randomRecords(rng: () => number): ProductRoomRecord[] {
  const records: ProductRoomRecord[] = [];
  let itemSeq = 0;
  const buildingCount = 1 + Math.floor(rng() * 3); // 1–3 buildings
  for (let b = 0; b < buildingCount; b += 1) {
    const productCount = 1 + Math.floor(rng() * 3); // 1–3 products
    for (let p = 0; p < productCount; p += 1) {
      const roomCount = 1 + Math.floor(rng() * 4); // 1–4 rooms
      for (let r = 0; r < roomCount; r += 1) {
        itemSeq += 1;
        records.push({
          itemId: `i${itemSeq}`,
          parExplicit: false,
          roomId: `b${b}-r${r}-p${p}`,
          roomName: `Room ${r}`,
          // Mix in 0-par rooms (no par here) and 0-onhand (empty) rooms.
          onhand: Math.floor(rng() * 12),
          par: Math.floor(rng() * 10), // 0..9 — 0 means "no par in this room"
          productKey: `p${p}`, // shared across buildings → exercises cross-building combine
          productName: `Product ${p}`,
          buildingId: `b${b}`,
        });
      }
    }
  }
  return records;
}

describe('verdict consistency net', () => {
  it('per-item path agrees with the board path on every fuzzed layout', () => {
    const rng = makeRng(0xc0ffee);
    for (let iter = 0; iter < 400; iter += 1) {
      const records = randomRecords(rng);
      const verdicts = buildItemVerdicts(records);
      const actionByGroup = new Map<string, 'buy' | 'move' | 'ok'>();
      for (const d of decideAllReorders(records)) {
        actionByGroup.set(`${d.buildingId} ${d.productKey}`, d.decision.action);
      }

      for (const rec of records) {
        const action = actionByGroup.get(`${rec.buildingId} ${rec.productKey}`);
        expect(action, `every group has a board decision (iter ${iter})`).toBeDefined();
        expect(verdicts.get(rec.itemId), `item ${rec.itemId} (iter ${iter})`).toBe(
          expectedVerdict(action!, isShort(rec)),
        );
      }
    }
  });

  it('cross-building aggregate (combineVerdicts) matches the priority of per-building actions', () => {
    const rng = makeRng(0x1234abcd);
    for (let iter = 0; iter < 400; iter += 1) {
      const records = randomRecords(rng);
      const verdicts = buildItemVerdicts(records);

      // Per-building action for each (building, product).
      const actions = decideAllReorders(records);
      // Group product → all its room verdicts, and product → all building actions.
      const productVerdicts = new Map<string, ItemVerdict[]>();
      for (const rec of records) {
        const list = productVerdicts.get(rec.productKey) ?? [];
        list.push(verdicts.get(rec.itemId)!);
        productVerdicts.set(rec.productKey, list);
      }
      const productActions = new Map<string, ('buy' | 'move' | 'ok')[]>();
      for (const d of actions) {
        const list = productActions.get(d.productKey) ?? [];
        list.push(d.decision.action);
        productActions.set(d.productKey, list);
      }

      for (const [productKey, vlist] of productVerdicts) {
        const acts = productActions.get(productKey)!;
        const priority: ItemVerdict = acts.includes('buy')
          ? 'restock'
          : acts.includes('move')
            ? 'move'
            : 'ok';
        expect(combineVerdicts(vlist), `product ${productKey} (iter ${iter})`).toBe(priority);
      }
    }
  });

  it('the pill never under-warns: a restock item is crit, a move item is violet', () => {
    const rng = makeRng(0x5eed);
    for (let iter = 0; iter < 200; iter += 1) {
      const records = randomRecords(rng);
      const verdicts = buildItemVerdicts(records);
      for (const rec of records) {
        const verdict = verdicts.get(rec.itemId)!;
        const { status } = deriveItemStatus({
          quantity_on_hand: rec.onhand,
          reorder_point: rec.par > 0 ? rec.par : null,
        });
        const sev = boardSeverity(status, verdict);
        if (verdict === 'restock') expect(sev, `restock must be crit (iter ${iter})`).toBe('crit');
        if (verdict === 'move') expect(sev, `move must be violet (iter ${iter})`).toBe('move');
        // An item the board calls a buy/move can never read as a calm green pill.
        if (verdict !== 'ok') expect(sev).not.toBe('ok');
      }
    }
  });
});
