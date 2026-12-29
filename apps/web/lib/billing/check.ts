export interface BillingFields {
  billing_status: string;
  trial_ends_at: string;
  /** Whether a card is on file. Optional — callers that don't load it get the
   *  strict (no-grace) behavior. See the trialing rule below. */
  has_payment_method?: boolean | null;
}

/**
 * Returns true when the workspace should be in read-only "trial-ended" lock.
 *
 * Rules:
 *   - billing_status === 'active'  → unlocked
 *   - billing_status === 'trialing' → unlocked while the trial is unexpired, OR a
 *     card is on file. The card grace covers Stripe→DB webhook lag: a customer who
 *     added a card but whose status hasn't flipped to 'active' yet must not be
 *     locked out (the prod webhook has a history of silent stalls). An unparseable
 *     trial date fails CLOSED (locked) — every non-trialing status already does.
 *   - any other status (past_due, canceled, locked, trialing past expiry w/o card) → locked
 */
export function isWorkspaceLocked(org: BillingFields): boolean {
  if (org.billing_status === 'active') return false;
  if (org.billing_status === 'trialing') {
    if (org.has_payment_method) return false;
    const trialEnd = new Date(org.trial_ends_at).getTime();
    // Fail closed on an unparseable/garbage date (NaN <= now is false → would leak unlocked).
    return !Number.isFinite(trialEnd) || trialEnd <= Date.now();
  }
  return true;
}
