type UrgencyLevel = 'low' | 'medium' | 'high' | 'critical';

export interface UrgencyResult {
  urgency: UrgencyLevel;
  daysUntilStockout: number | null;
  /** Trailing burn rate (units/day) for this item, when known. Carried so the
   * research sweep can annualize per-unit savings without recomputing it. */
  unitsPerDay?: number | null;
}

const MEDICAL_CATEGORIES = new Set([
  'pharmacy',
  'medication',
  'medical_supply',
  'controlled_substance',
]);

export function defaultLeadDays(category: string | null): number {
  if (category && MEDICAL_CATEGORIES.has(category.toLowerCase())) return 7;
  return 3;
}

export function computeUrgency(
  burnRate: number | null,
  qoh: number,
  leadDays: number,
): UrgencyResult {
  if (!burnRate || qoh <= 0) return { urgency: 'low', daysUntilStockout: null };

  const days = Math.floor(qoh / burnRate);

  let urgency: UrgencyLevel;
  if (days <= leadDays) urgency = 'critical';
  else if (days <= leadDays * 2) urgency = 'high';
  else if (days <= leadDays * 4) urgency = 'medium';
  else urgency = 'low';

  return { urgency, daysUntilStockout: days };
}

export function proposeReorderThreshold(burnRate: number, leadDays: number): number {
  return Math.max(Math.ceil(burnRate * leadDays * 1.5), 1);
}
