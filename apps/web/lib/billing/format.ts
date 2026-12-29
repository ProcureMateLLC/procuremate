/**
 * Format a billing date for human-facing copy (emails, disclosures, UI).
 * Accepts a Unix-seconds timestamp (Stripe) or an ISO string (our DB) and renders
 * e.g. "July 30, 2026". Returns '' for null/invalid so callers can guard on falsy.
 * UTC to keep the rendered date stable regardless of server timezone.
 */
export function formatBillingDate(value: number | string | null | undefined): string {
  if (value == null) return '';
  const d = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
