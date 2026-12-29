/**
 * PM-432 seeding planner — pure, no I/O. Turns the par engine's facility-level
 * recommendations (`recommendOrgPars`) into per-row `reorder_point` writes for
 * the items a facility actually stocks.
 *
 * Matching is deliberately conservative: a coefficient line matches a product
 * when EVERY meaningful token of the line's name appears in the product's
 * name ("Exam gloves" → "Nitrile Exam Gloves Medium 100ct"; "Paper towels"
 * never reaches "Toilet Paper"). A line nothing matches is reported, not
 * guessed at; an item no line matches is left exactly as it was.
 *
 * Allocation follows the stock: a line's facility par is split across the
 * DISTINCT products that match it by their share of on-hand stock (never
 * double-counted per product), and each product's share is split across its
 * rooms the same way — a main supply room outweighs a floor closet because
 * that is where the stock sits. Pack sizes round each room target up, matching
 * `allocatePar`'s contract that room pars sum to at least the facility par.
 *
 * The one inviolable rule: a target a human chose (source 'operator', or the
 * legacy null that predates provenance) is never overwritten. Rows this
 * seeder itself recommended earlier are fair game, so re-runs are idempotent
 * against fresher volume numbers.
 */
import { allocatePar, type FacilityParLine } from './par-engine';

export interface SeedableItemRow {
  /** inventory_items.id — one row per (product, room). */
  id: string;
  displayName: string;
  canonicalItemId: string | null;
  roomId: string | null;
  quantityOnHand: number;
  reorderPoint: number | null;
  reorderPointSource: 'operator' | 'recommended' | null;
}

export interface ParSeedWrite {
  itemRowId: string;
  reorderPoint: number;
}

export interface ParSeedPlan {
  writes: ParSeedWrite[];
  /** Coefficient lines no stocked product matched (names, for the summary). */
  unmatchedLines: string[];
  /** Stocked products no coefficient line covers — left untouched. */
  unmatchedItems: number;
  /** Rows skipped because a human already set their target. */
  skippedOperatorRows: number;
}

/** Words too generic to anchor a match on their own. */
const STOP_TOKENS = new Set(['the', 'and', 'of', 'a', 'an', 'per']);

function tokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_TOKENS.has(t));
}

/** Every meaningful token of the line name appears in the item name. */
function lineMatchesItem(lineTokens: string[], itemName: string): boolean {
  if (lineTokens.length === 0) return false;
  const item = new Set(tokens(itemName));
  return lineTokens.every((t) => item.has(t));
}

/** Rows sharing a product identity: canonical id, else normalized name. */
function productKeyForRow(row: SeedableItemRow): string {
  return row.canonicalItemId ?? `name:${tokens(row.displayName).join(' ')}`;
}

export function planParSeeding(input: {
  lines: FacilityParLine[];
  items: SeedableItemRow[];
}): ParSeedPlan {
  const byProduct = new Map<string, SeedableItemRow[]>();
  for (const item of input.items) {
    const key = productKeyForRow(item);
    const list = byProduct.get(key);
    if (list) list.push(item);
    else byProduct.set(key, [item]);
  }

  const writes: ParSeedWrite[] = [];
  const unmatchedLines: string[] = [];
  let skippedOperatorRows = 0;
  const matchedProducts = new Set<string>();
  // A product matches at most ONE line (first match wins, in library order) so
  // overlapping vocabularies can't stack two facility pars onto one item.
  const claimedProducts = new Set<string>();

  for (const line of input.lines) {
    if (line.facilityPar <= 0) continue;
    const lineTokens = tokens(line.itemName);

    const products = [...byProduct.entries()].filter(
      ([key, rows]) =>
        !claimedProducts.has(key) && lineMatchesItem(lineTokens, rows[0]!.displayName),
    );
    if (products.length === 0) {
      unmatchedLines.push(line.itemName);
      continue;
    }
    for (const [key] of products) {
      claimedProducts.add(key);
      matchedProducts.add(key);
    }

    // Split the line's facility par across its matching products by stock
    // share. Equal weights only when nothing is stocked anywhere — raw
    // quantities otherwise, so smoothing can't push a share across a pack
    // boundary and inflate the rounded total.
    const productQty = products.map(([key, rows]) => ({
      roomId: key, // reusing allocatePar's shape; "room" here is a product
      weight: rows.reduce((s, r) => s + Math.max(0, r.quantityOnHand), 0),
    }));
    const productShares = productQty.some((s) => s.weight > 0)
      ? productQty
      : productQty.map((s) => ({ ...s, weight: 1 }));
    const perProduct = allocatePar(line.facilityPar, line.packSize, productShares);

    for (const [key, rows] of products) {
      const productPar = perProduct.find((p) => p.roomId === key)?.par ?? 0;
      if (productPar <= 0) continue;

      const seedable = rows.filter(
        (r) =>
          !(r.reorderPoint != null && r.reorderPoint > 0 && r.reorderPointSource !== 'recommended'),
      );
      skippedOperatorRows += rows.length - seedable.length;
      if (seedable.length === 0) continue;

      const roomQty = seedable.map((r) => ({
        roomId: r.id, // allocate by ROW so two par-less rows in one room both land
        weight: Math.max(0, r.quantityOnHand),
      }));
      const roomShares = roomQty.some((s) => s.weight > 0)
        ? roomQty
        : roomQty.map((s) => ({ ...s, weight: 1 }));
      for (const alloc of allocatePar(productPar, line.packSize, roomShares)) {
        if (alloc.par > 0) writes.push({ itemRowId: alloc.roomId, reorderPoint: alloc.par });
      }
    }
  }

  const unmatchedItems = [...byProduct.keys()].filter((k) => !matchedProducts.has(k)).length;
  return { writes, unmatchedLines, unmatchedItems, skippedOperatorRows };
}
