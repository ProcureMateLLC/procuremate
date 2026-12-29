import Link from 'next/link';

/**
 * Informational free-trial banner shown in the app shell while billing_status is
 * 'trialing'. Tells the user how many days remain and points to Settings → Billing
 * to add a card. Turns to a warning tone in the final stretch. Purely server-
 * rendered — no card-on-file check (cheap + always truthful: once the first charge
 * succeeds the status flips to 'active' and the banner disappears).
 *
 * Styling lives in `design.css` (`.pm-trial-banner`) so it stays token-driven and
 * theme-aware rather than carrying one-off inline colors.
 */
export function TrialBanner({ daysLeft, ended = false }: { daysLeft: number; ended?: boolean }) {
  const urgent = ended || daysLeft <= 3;
  const dayWord = daysLeft === 1 ? 'day' : 'days';
  const message = ended
    ? 'Your free trial has ended.'
    : daysLeft <= 0
      ? 'Your free trial ends today.'
      : `Free trial — ${daysLeft} ${dayWord} left.`;
  return (
    <Link
      href="/settings?tab=billing"
      className={`pm-shell-banner pm-trial-banner ${urgent ? 'is-urgent' : ''}`}
    >
      <span className="pm-shell-banner-msg">
        {message}{' '}
        <span className="pm-shell-banner-note">Add a payment method to keep your access.</span>
      </span>
      <span className="pm-shell-banner-action">Manage billing →</span>
    </Link>
  );
}
