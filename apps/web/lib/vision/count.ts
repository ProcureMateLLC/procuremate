import type { CountConfidence } from '@procuremate/shared-types';

export type { CountConfidence };

/** Historical detector evidence may still be present on cached review rows. */
export type CountSource = 'detector_confirmed' | 'detector' | 'vlm';

/**
 * Compare a shelf reader's count with its list of visible units. A disagreement
 * requires human review; an absent count is never replaced with an invented 1.
 * Explicit null means the model could not count, even if it saw a few units.
 */
export function resolveCount(
  quantityRaw: unknown,
  observedRaw: unknown,
): { quantity: number | null; count_confidence: CountConfidence } {
  if (quantityRaw === null) return { quantity: null, count_confidence: 'low' };
  const explicit = toNonNegInt(quantityRaw);
  const observed = toStringArray(observedRaw);

  if (explicit !== null) {
    const consistent = observed.length === 0 || observed.length === explicit;
    return { quantity: explicit, count_confidence: consistent ? 'high' : 'low' };
  }

  if (observed.length > 0) return { quantity: observed.length, count_confidence: 'low' };
  return { quantity: null, count_confidence: 'low' };
}

export function coerceCountConfidence(value: unknown): CountConfidence | null {
  return value === 'high' || value === 'low' ? value : null;
}

/** A model's confidence cannot overrule an unknown or inconsistent count. */
export function resolveCountConfidence(
  rawSelfReport: unknown,
  resolved: { quantity: number | null; count_confidence: CountConfidence },
  finalQuantity: number | null,
): CountConfidence {
  if (finalQuantity === null || finalQuantity !== resolved.quantity) return 'low';
  if (resolved.count_confidence === 'low') return 'low';
  return coerceCountConfidence(rawSelfReport) ?? resolved.count_confidence;
}

/** Coerce to a non-negative integer, or null when absent or not a finite number. */
export function toNonNegInt(value: unknown): number | null {
  if (typeof value === 'string' && !value.trim()) return null;
  const number = typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) return null;
  const rounded = Math.round(number);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

/** Coerce the enumeration to nonempty labels. */
export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is string | number => typeof entry === 'string' || typeof entry === 'number',
    )
    .map((entry) => String(entry).trim())
    .filter(Boolean);
}
