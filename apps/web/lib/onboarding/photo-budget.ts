/**
 * Onboarding photo caps.
 *
 * Vision calls during onboarding draw down the org's included AI credit before
 * the operator has used the product once. While no card is on file, onboarding
 * parses a bounded number of photos; with a card, the standard per-batch limit
 * applies and nothing is capped overall.
 *
 * Tunable here, deliberately: flow code reads these, never its own numbers.
 */

export const ONBOARDING_PHOTOS_PER_ROOM_NO_CARD = 4;
export const ONBOARDING_PHOTOS_TOTAL_NO_CARD = 12;
/** Matches MAX_PHOTOS in the shared capture modal. */
export const ONBOARDING_PHOTOS_PER_ROOM_WITH_CARD = 12;

export interface PhotoBudgetInput {
  hasPaymentMethod: boolean;
  /** Photos already parsed during this onboarding. */
  photosUsed: number;
}

export interface PhotoBudget {
  /** Most photos this room may parse right now. */
  perRoom: number;
  /** Photos left across the whole onboarding; null when uncapped. */
  remaining: number | null;
  exhausted: boolean;
}

export function photoBudget({ hasPaymentMethod, photosUsed }: PhotoBudgetInput): PhotoBudget {
  if (hasPaymentMethod) {
    return {
      perRoom: ONBOARDING_PHOTOS_PER_ROOM_WITH_CARD,
      remaining: null,
      exhausted: false,
    };
  }

  const remaining = Math.max(0, ONBOARDING_PHOTOS_TOTAL_NO_CARD - Math.max(0, photosUsed));
  return {
    perRoom: Math.min(ONBOARDING_PHOTOS_PER_ROOM_NO_CARD, remaining),
    remaining,
    exhausted: remaining === 0,
  };
}
