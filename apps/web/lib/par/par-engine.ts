/**
 * Universal par engine (Location System v2 §4.2) — one vertical-neutral formula
 * for every business:
 *
 *   par = daily activity volume
 *         × consumption per unit of activity   (the per-type coefficient)
 *         × days of supply
 *         × (1 + buffer)
 *       → rounded UP to a whole pack / case
 *
 * The operator supplies two things at onboarding: an operation type and a typical
 * daily activity volume (covers/day, residents, people served/day…). Mate supplies
 * the consumption-per-unit coefficient from a per-type library the user never sees.
 * Optional refiners (staff count, days open/week, restock cadence) tune the inputs.
 *
 * Pure + dependency-free so the math is unit-tested directly; loaders and the
 * onboarding flow feed it the numbers.
 */

/** A per-type coefficient: how many units of an item one activity-unit consumes/day. */
export interface ConsumptionCoefficient {
  itemKey: string;
  itemName: string;
  /** Units consumed per activity-unit per day (e.g. 0.5 gloves per cover). */
  unitsPerActivityPerDay: number;
  /** Whole units per ordering pack/case (par is rounded up to a multiple of this). */
  packSize: number;
  /**
   * Whether this item scales with activity volume. Consumables/packaging do
   * (strong cold-start); menu-driven food ingredients do not (lean on supplies and
   * let ingredients self-correct — §4.3).
   */
  scalesWithActivity: boolean;
}

export interface ParInputs {
  /** Typical daily activity volume (covers/day, residents, people served/day…). */
  dailyActivity: number;
  /** Days of supply to hold (from restock cadence, else a category default). */
  daysOfSupply: number;
  /** Small safety buffer as a fraction, e.g. 0.1 = +10%. */
  buffer: number;
}

/** Round up to the next whole pack (≥ 1 pack when any demand exists). */
export function roundUpToPack(raw: number, packSize: number): number {
  const pack = packSize > 0 ? packSize : 1;
  if (raw <= 0) return 0;
  return Math.max(pack, Math.ceil(raw / pack) * pack);
}

/** Cold-start par for one item from the formula. Returns 0 when nothing is consumed. */
export function computePar(coeff: ConsumptionCoefficient, inputs: ParInputs): number {
  const activity = Math.max(0, inputs.dailyActivity);
  const days = Math.max(0, inputs.daysOfSupply);
  const buffer = Math.max(0, inputs.buffer);
  const demandPerDay = activity * Math.max(0, coeff.unitsPerActivityPerDay);
  const raw = demandPerDay * days * (1 + buffer);
  return roundUpToPack(raw, coeff.packSize);
}

/** A computed facility-level par for one item, before room allocation. */
export interface FacilityParLine {
  itemKey: string;
  itemName: string;
  facilityPar: number;
  packSize: number;
}

/** Compute facility-level pars for a whole item library in one pass. */
export function computeFacilityPars(
  library: ConsumptionCoefficient[],
  inputs: ParInputs,
): FacilityParLine[] {
  return library.map((c) => ({
    itemKey: c.itemKey,
    itemName: c.itemName,
    facilityPar: computePar(c, inputs),
    packSize: c.packSize,
  }));
}

/**
 * Allocate a facility par across the rooms that stock the item, by each room's
 * share of the activity it serves (central supply gets the full volume; a station
 * gets its share). Each room's par is rounded up to a pack, so the summed room pars
 * are ≥ the facility par — which is the intended behavior (room pars define the
 * facility par; §1.3).
 */
export function allocatePar(
  facilityPar: number,
  packSize: number,
  shares: { roomId: string; weight: number }[],
): { roomId: string; par: number }[] {
  const totalWeight = shares.reduce((s, r) => s + Math.max(0, r.weight), 0);
  if (totalWeight <= 0 || facilityPar <= 0) {
    return shares.map((s) => ({ roomId: s.roomId, par: 0 }));
  }
  return shares.map((s) => ({
    roomId: s.roomId,
    par: roundUpToPack((facilityPar * Math.max(0, s.weight)) / totalWeight, packSize),
  }));
}
