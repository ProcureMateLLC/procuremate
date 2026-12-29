/**
 * Decide whether the free-trial banner shows and how many days remain.
 *
 * Shows only while the org is on its first free month (`trialing` with a
 * `trial_ends_at`) AND no card is on file — once a card is saved the banner would
 * just nag someone who's already set, so it's hidden. Returns null when there's
 * nothing to show. `has_payment_method` being null/undefined counts as "no card"
 * (safe default: a trial user is nudged rather than silently un-nudged).
 *
 * Pure so it can be unit-tested; the app shell passes `Date.now()` for `nowMs`.
 */
export function resolveTrialBanner(
  org: {
    billing_status: string | null;
    trial_ends_at: string | null;
    has_payment_method: boolean | null;
  } | null,
  nowMs: number,
): { daysLeft: number; ended: boolean } | null {
  if (org?.billing_status !== 'trialing' || !org.trial_ends_at) return null;
  if (org.has_payment_method) return null;
  const trialEndMs = new Date(org.trial_ends_at).getTime();
  const daysLeft = Math.max(0, Math.ceil((trialEndMs - nowMs) / 86_400_000));
  // `ended` distinguishes a trial that has actually lapsed (show "trial ended") from
  // one ending later today (daysLeft 0 but still active) — with enforcement OFF a
  // lapsed trial otherwise shows "0 days left" forever.
  const ended = Number.isFinite(trialEndMs) && trialEndMs <= nowMs;
  return { daysLeft, ended };
}
