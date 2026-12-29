// Single source of truth for how a quantity is expressed in its tracking unit.
//
// Items carry an optional `unit` column (e.g. "case", "box", "ea"). Before this
// helper the dashboard hardcoded "units" while Ask Mate read the real column, so
// the same item could read "1 unit", "Order 4 packs", and "1 case" across
// surfaces. Everything that displays a count should go through here so an item
// reads the same way everywhere.

import { singularize } from '@/lib/inventory/normalize';

/**
 * Units that read the same at any count, so no suffix is ever added. The
 * abbreviations are here because they're too short for `singularize` to treat as
 * plurals (it leaves 3-letter words alone for "gas"/"bus"), which would otherwise
 * leave "pcs" to become "pcses".
 */
const IRREGULAR: Record<string, string> = {
  each: 'each',
  ea: 'ea',
  pcs: 'pcs',
  oz: 'oz',
  lbs: 'lbs',
};

/** Pluralize an item's unit for a given count, with a generic fallback. */
export function pluralizeUnit(unit: string | null | undefined, n: number): string {
  const raw = (unit ?? '').trim();
  if (!raw) return n === 1 ? 'unit' : 'units';
  // Reduce to the singular FIRST: people type the unit already plural ("12
  // boxes"), and suffixing that gave "boxeses" / "packses" on every surface that
  // shows a count. Singularizing is also what makes a plural-typed unit read
  // correctly at one ("1 box", not "1 boxes").
  const u = singularize(raw);
  const lower = u.toLowerCase();
  if (IRREGULAR[lower]) return IRREGULAR[lower];
  if (n === 1) return u;
  // Good-enough English pluralization for common storage units:
  // case→cases, box→boxes, bunch→bunches, tray→trays, pantry→pantries.
  if (/(s|x|z|ch|sh)$/i.test(u)) return `${u}es`;
  if (/[^aeiou]y$/i.test(u)) return `${u.slice(0, -1)}ies`;
  return `${u}s`;
}
