import { AI_CREDIT_SESSION_KIND, isCreditPack, type CreditPackMicros } from './packs';

/**
 * The only fields of a Stripe Checkout Session the grant decision depends on.
 * Declared structurally rather than as Stripe.Checkout.Session so the rule stays
 * pure and testable without constructing a full Stripe object.
 */
export interface CreditSessionInput {
  payment_status?: string | null;
  metadata?: Record<string, string> | null;
}

export type CreditSessionVerdict =
  /** Paid, ours, and the amount is allowlisted — grant exactly this. */
  | { kind: 'grant'; orgId: string; amountMicros: CreditPackMicros }
  /** Not an AI-credit purchase; some other session sharing the endpoint. */
  | { kind: 'not_credit' }
  /** Ours, but no money has settled yet. Try again later; never an error. */
  | { kind: 'pending' }
  /** Ours and paid, but unusable as-is. Someone has paid and is owed credit. */
  | { kind: 'invalid'; reason: 'no_org' | 'bad_amount' };

/**
 * Decide whether a Checkout Session should grant AI credit, and for whom.
 *
 * Single source of truth for the three surfaces that ask: the `checkout.session
 * .completed` webhook, the checkout return URL, and the reconciliation sweep.
 * They differ only in what they DO with each verdict — the webhook throws on
 * `invalid` so Stripe retries, the return URL answers 422, the sweep logs and
 * moves on — never in how the verdict is reached.
 *
 * Every input comes from Stripe. Nothing here is caller-supplied, so a browser
 * cannot influence whether credit is granted or how much. Callers that also
 * have a caller identity (the return URL) still compare the org themselves.
 *
 * The `pending` / `invalid` split is load-bearing: delayed-notification methods
 * (ACH, Bacs) legitimately come back unsettled, and treating that as a failure
 * would make the webhook throw on a session behaving normally.
 */
export function readCreditSession(cs: CreditSessionInput): CreditSessionVerdict {
  if (cs.metadata?.kind !== AI_CREDIT_SESSION_KIND) return { kind: 'not_credit' };

  // 'no_payment_required' (a 100% coupon) is deliberately not a grant: nobody
  // paid, so nobody is owed credit.
  if (cs.payment_status !== 'paid') return { kind: 'pending' };

  const orgId = cs.metadata.organization_id;
  if (!orgId) return { kind: 'invalid', reason: 'no_org' };

  const amountMicros = Number(cs.metadata.amount_micros);
  if (!isCreditPack(amountMicros)) return { kind: 'invalid', reason: 'bad_amount' };

  return { kind: 'grant', orgId, amountMicros };
}
