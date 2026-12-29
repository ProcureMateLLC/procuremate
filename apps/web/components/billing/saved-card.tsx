import type { SavedCard } from '@/lib/stripe/payment-method';

const BRAND_LABEL: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'Amex',
  discover: 'Discover',
  jcb: 'JCB',
  diners: 'Diners Club',
  unionpay: 'UnionPay',
};

/**
 * One-line "card on file" confirmation for the billing pane. Shows the brand +
 * last4 and, during a trial, when the first charge lands — so a user who added a
 * card sees it saved (the setup-mode checkout never surfaces this).
 */
export function SavedCardLine({
  card,
  firstChargeLabel,
}: {
  card: SavedCard;
  firstChargeLabel: string | null;
}) {
  const brand = BRAND_LABEL[card.brand] ?? card.brand.charAt(0).toUpperCase() + card.brand.slice(1);
  return (
    <div style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}>
      {brand} •••• {card.last4} · saved
      {firstChargeLabel ? ` — first charge ${firstChargeLabel}` : ''}
    </div>
  );
}
