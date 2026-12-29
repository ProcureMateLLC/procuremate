'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { StockDiscrepancyView } from '@/lib/inventory/stock-discrepancies';

/** Where a "Count may be off" flag is answered: its item's page, which has Count now. */
export function stockDiscrepancyHref(itemId: string): string {
  return `/inventory/${encodeURIComponent(itemId)}#count-may-be-off`;
}

/**
 * PM-621's one flag per item, beside (never instead of) the status pill and the
 * engine's verdict. A camera reading that would take the count below zero is a
 * warning that leads to the item's page, where Count now answers it; a recount
 * that already corrected the number is the grey pill, nothing to do. Never
 * violet: that means an internal move.
 *
 * `placement`:
 * - `in-link`: inside a row that is itself a link or a clickable row. An anchor
 *   may not contain another, so the warning is a button that stops the row's own
 *   click and navigates (as the needs-review pill does).
 * - `here`: on the item's own page, where the warning needs no link.
 * - default: a plain link.
 */
export function StockDiscrepancyPill({
  discrepancy,
  placement = 'link',
}: {
  discrepancy: StockDiscrepancyView | null | undefined;
  placement?: 'link' | 'in-link' | 'here';
}) {
  const router = useRouter();
  if (!discrepancy) return null;
  if (discrepancy.tone !== 'warn') {
    return (
      <span className="pm-pill" title={discrepancy.sentence}>
        {discrepancy.label}
      </span>
    );
  }
  if (placement === 'here') {
    return (
      <span className="pm-pill is-warn" title={discrepancy.sentence}>
        <span className="pm-dot" /> {discrepancy.label}
      </span>
    );
  }
  const href = stockDiscrepancyHref(discrepancy.itemId);
  if (placement === 'in-link') {
    return (
      <button
        type="button"
        className="pm-pill is-warn"
        title={discrepancy.sentence}
        aria-label={discrepancy.sentence}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          router.push(href);
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <span className="pm-dot" /> {discrepancy.label}
      </button>
    );
  }
  return (
    <Link
      href={href}
      className="pm-pill is-warn"
      title={discrepancy.sentence}
      aria-label={discrepancy.sentence}
    >
      <span className="pm-dot" /> {discrepancy.label}
    </Link>
  );
}
