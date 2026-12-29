/**
 * Prepaid AI credit packs.
 *
 * The amount is ALLOWLISTED rather than taken from the request. A client-chosen
 * amount would be self-consistent (you're charged what you asked to be granted),
 * but it hands an attacker a free parameter into a payment call and lets a UI
 * bug charge an arbitrary sum. Three fixed packs cost nothing in flexibility
 * that matters here.
 */
export const CREDIT_PACKS_MICROS = [10_000_000, 25_000_000, 50_000_000] as const;

export type CreditPackMicros = (typeof CREDIT_PACKS_MICROS)[number];

export function isCreditPack(amountMicros: unknown): amountMicros is CreditPackMicros {
  return (
    typeof amountMicros === 'number' &&
    (CREDIT_PACKS_MICROS as readonly number[]).includes(amountMicros)
  );
}

/** Stripe charges in cents. Micro-dollars divide exactly by 10,000 for every
 *  pack, so this is lossless — no rounding decides what a customer pays. */
export function packAmountCents(amountMicros: CreditPackMicros): number {
  return amountMicros / 10_000;
}

/** Marks a Checkout session as an AI-credit purchase so the webhook can tell it
 *  apart from the subscription/base-plan sessions on the same endpoint. */
export const AI_CREDIT_SESSION_KIND = 'ai_credit';
