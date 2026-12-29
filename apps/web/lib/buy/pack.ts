/**
 * Pack arithmetic — the difference between what a product COSTS per unit and
 * what a store will actually SELL you.
 *
 * `vendor_prices` stores `unit_price` as the price of one single unit and
 * `pack_size` as how many units come in the thing you buy (the research
 * pipeline is prompted exactly that way: "$8.99 for a 40-pack" → unitPrice 0.22,
 * packSize 40). Every comparison across vendors has to happen per unit, because
 * a 21-count bottle and a 30-count bottle are otherwise incomparable — but every
 * PURCHASE happens in whole packs, because that is what the retailer's product
 * page sells.
 *
 * Losing that distinction is a money bug, not a labelling one: an order priced
 * per unit but placed per pack under-states the charge by a factor of the pack
 * size. Keep the two apart deliberately.
 */

/**
 * A usable pack size. `pack_size` is NOT NULL with a default of 1, but rows
 * predate the column being populated and research can emit junk, so anything
 * that isn't a positive whole number collapses to "sold singly" — the reading
 * that can only under-promise.
 */
export function normalizePackSize(packSize: number | null | undefined): number {
  if (packSize == null || !Number.isFinite(packSize)) return 1;
  const whole = Math.trunc(packSize);
  return whole > 0 ? whole : 1;
}

/** What one pack costs: the landed per-unit price times the units in a pack. */
export function landedPackPrice(landedUnit: number, packSize: number | null | undefined): number {
  return landedUnit * normalizePackSize(packSize);
}

/**
 * How many whole packs cover a shortfall of `units`. Always rounds UP and never
 * returns zero: you cannot buy 1.9 bottles, and "add to cart" must always add
 * something.
 */
export function packsForUnits(units: number, packSize: number | null | undefined): number {
  const size = normalizePackSize(packSize);
  if (!Number.isFinite(units) || units <= 0) return 1;
  return Math.max(1, Math.ceil(units / size));
}

/**
 * What to call `count` of the things you buy: packs when the item comes in packs,
 * units when it is sold singly. One word for every surface that counts an order
 * (the card, the store comparison, the cart), so none of them says "1 packs"
 * or counts a single bottle as a pack.
 */
export function packNoun(count: number, packSize: number | null | undefined): string {
  const inPacks = normalizePackSize(packSize) > 1;
  if (count === 1) return inPacks ? 'pack' : 'unit';
  return inPacks ? 'packs' : 'units';
}
