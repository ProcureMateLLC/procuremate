import Link from 'next/link';
import { formatArgusTokens } from '@procuremate/shared-types';

/**
 * The sidebar meter was permanent chrome for a rare condition. Keep the
 * number in Settings and interrupt the workspace only when action is useful:
 * at 90% of the monthly allowance, or when AI is already paused.
 */
export function AiCreditBanner({
  pctUsed,
  blocked,
  canManage,
  purchasedRemainingMicros,
}: {
  pctUsed: number;
  blocked: boolean;
  canManage: boolean;
  purchasedRemainingMicros: number;
}) {
  if (!blocked && pctUsed < 90) return null;

  const hasPurchasedCredit = purchasedRemainingMicros > 0;
  const message = blocked
    ? 'AI is paused — this month’s credit is used up.'
    : `Included AI credit is ${pctUsed}% used this month.`;
  const note = hasPurchasedCredit
    ? `${formatArgusTokens(purchasedRemainingMicros)} purchased Argus tokens are still available.`
    : canManage
      ? 'Add credit now or wait for the monthly reset.'
      : 'A workspace manager can add more credit.';
  const className = `pm-shell-banner pm-ai-credit-banner ${blocked ? 'is-blocked' : ''}`;

  if (!canManage) {
    return (
      <div className={className} role="status">
        <span className="pm-shell-banner-msg">
          {message} <span className="pm-shell-banner-note">{note}</span>
        </span>
      </div>
    );
  }

  return (
    <Link href="/settings/ai-usage" className={className}>
      <span className="pm-shell-banner-msg">
        {message} <span className="pm-shell-banner-note">{note}</span>
      </span>
      <span className="pm-shell-banner-action">Manage AI credit →</span>
    </Link>
  );
}
