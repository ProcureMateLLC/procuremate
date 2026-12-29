'use client';
import { formatSpendMoney } from '@/lib/reports/spend-metrics';
import { spendEmptyState, spendTotals } from '@/lib/reports/spend-report';
import { spendScopeHref } from '@/lib/reports/spend-scope';
import { track } from '@/lib/analytics/track';
import type { PendingSpend, PurchasingSummaryState } from '@/lib/reports/spend-explorer-load';

export function PendingPurchases({
  pending,
  canReview,
}: {
  pending: PendingSpend;
  canReview: boolean;
}) {
  return (
    <div className="rep-spend-pending">
      <p>
        {pending.count} {pending.count === 1 ? 'document needs' : 'documents need'} review · amounts
        unverified · entire workspace queue
      </p>
      {pending.status === 'available' ? (
        <>
          {pending.amounts.map((a) => (
            <p key={a.currency + ':' + a.exponent}>
              Unreviewed known amounts: {formatSpendMoney(a)}
            </p>
          ))}
          {pending.unknown > 0 ? (
            <p>
              {pending.unknown} {pending.unknown === 1 ? 'amount is' : 'amounts are'} unknown.
            </p>
          ) : null}
        </>
      ) : pending.count > 0 ? (
        <p>
          {pending.status === 'restricted'
            ? 'Private amounts require purchase review permission.'
            : 'Unreviewed amounts could not be loaded. Reload to try again.'}
        </p>
      ) : null}
      {pending.count > 0 ? (
        <p className="pm-type-callout mt-2 text-ink-2">
          Drafts may overlap or be duplicates. They are excluded from verified spend.{' '}
          {canReview ? (
            <a className="pm-teal-link" href="/buy?tab=receiving&add=1&mode=purchase-review">
              Review purchases
            </a>
          ) : (
            'Ask an owner or manager to review them.'
          )}
        </p>
      ) : null}
    </div>
  );
}
export function PurchasingSummary({ state }: { state: PurchasingSummaryState }) {
  if (state.status === 'upgrade')
    return (
      <section className="pm-home-card rep-spend-section" aria-label="Purchasing summary">
        <h2 className="pm-seclab">Purchasing</h2>
        <p>
          Verified spend reports are included with Pro.{' '}
          {state.canManage ? (
            <a className="pm-teal-link" href="/settings?tab=billing">
              View Pro plan
            </a>
          ) : (
            'Ask an owner or manager about Pro.'
          )}
        </p>
      </section>
    );
  if (state.status === 'unavailable')
    return (
      <section className="pm-home-card rep-spend-section" aria-label="Purchasing summary">
        <p role="status">Purchasing information could not be loaded.</p>
        <button type="button" className="pm-btn" onClick={() => window.location.reload()}>
          Retry purchasing summary
        </button>
      </section>
    );
  const views = [
    ['Captured spend', state.current],
    ['Recorded payments less refunds', state.cash],
    ['Remaining order commitments', state.commitments],
  ] as const;
  return (
    <section className="pm-home-card rep-spend-section" aria-label="Purchasing summary">
      <h2 className="pm-seclab">Purchasing · last 30 days</h2>
      <div className="rep-purchasing-grid">
        {views.map(([label, metrics]) => (
          <div key={label}>
            <h3>{label}</h3>
            {spendTotals(metrics).length ? (
              spendTotals(metrics).map((m) => (
                <p key={m.currency + ':' + m.exponent}>
                  <strong>{formatSpendMoney(m)}</strong>
                </p>
              ))
            ) : (
              <p>{spendEmptyState(metrics)}</p>
            )}
          </div>
        ))}
      </div>
      <p className="pm-type-callout mt-2 text-ink-2">
        Captured spend includes verified purchases less linked supplier credits, not all company
        spending. Source coverage is unknown. These views overlap; do not add them together. Dates{' '}
        {state.current.request.start} through {state.current.request.end} (end excluded),{' '}
        {state.current.request.timezone}.
      </p>
      <p className="pm-type-callout mt-2 text-ink-2">
        Payments use their payment dates. A payment total does not prove that a particular purchase
        is paid. Purchase and payment evidence do not confirm stock received; review receiving
        separately.
      </p>
      <p className="pm-type-callout mt-2 text-ink-2">
        {state.current.freshness.latestIngestedAt
          ? `Latest purchase evidence recorded ${state.current.freshness.latestIngestedAt}.`
          : 'No verified purchase evidence yet.'}
      </p>
      <PendingPurchases pending={state.pending} canReview={state.canReview} />
      <a
        className="pm-teal-link"
        href={spendScopeHref(state.current.request)}
        onClick={() => track('spend_details_opened', { surface: 'restock' })}
      >
        View spend details
      </a>
    </section>
  );
}
