/**
 * Order a room's stock for the guest "took stock out" screen so the items a room
 * usually gives up float to the top ("usual"), instead of a flat alphabetical list.
 * Pure so the ordering rules are unit-tested directly; the loader supplies the take
 * counts from the ledger.
 */
export interface StockRow {
  itemId: string;
  displayName: string;
  quantityOnHand: number;
  unit: string | null;
}

/** How often (and how recently) an item has been taken from this room. */
export interface TakeStat {
  count: number;
  last: string; // ISO of the most recent take
}

export interface RankedStock extends StockRow {
  /** True when this item has been taken from here before — surfaced as "Usual". */
  usual: boolean;
}

export function rankStockByUsual(items: StockRow[], takes: Map<string, TakeStat>): RankedStock[] {
  const count = (id: string) => takes.get(id)?.count ?? 0;
  return items
    .map((i) => ({ ...i, usual: count(i.itemId) > 0 }))
    .sort((a, b) => {
      // Most-taken first; ties broken by most-recently-taken, then name so the order
      // is stable and predictable when nothing has been taken yet.
      const ca = count(a.itemId);
      const cb = count(b.itemId);
      if (ca !== cb) return cb - ca;
      if (ca > 0) {
        const la = takes.get(a.itemId)?.last ?? '';
        const lb = takes.get(b.itemId)?.last ?? '';
        if (la !== lb) return la < lb ? 1 : -1;
      }
      return a.displayName.localeCompare(b.displayName);
    });
}
