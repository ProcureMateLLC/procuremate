import Link from 'next/link';
import type { PosShadowReview as Review } from '@/lib/pos/normalize';

const kindLabel = {
  sale: 'Sale',
  physical_return: 'Physical return',
  financial_refund: 'Financial refund',
  maintained_count: 'POS count',
};
const cutoverLabel = {
  historical_only: 'Before the declared opening count — history only',
  count_reconciliation_only: 'POS count reconciliation — no second sale deduction',
  awaiting_cutover_protocol: 'Count cutoff verification pending',
  unknown_cutoff: 'Count anchor or exact cutoff unknown',
};

/** Observation review deliberately has no form, approval button or write callback. */
export function PosShadowReview({
  review,
  unavailable = false,
}: {
  review: Review | null;
  unavailable?: boolean;
}) {
  if (!unavailable && !review?.revisions.length) return null;
  return (
    <section className="pm-home-card" aria-labelledby="pos-shadow-heading">
      <div className="pm-home-card-hd">
        <h3 id="pos-shadow-heading">POS observations</h3>
        <span className="pm-pill">Observation preview</span>
      </div>
      <p>
        Review product mappings and source quantities here. Customer sales are separate from
        supplier spending.
      </p>
      <p>
        This preview does not apply stock changes or certify source freshness. Current authority and
        actual count corrections are managed in Stock reconciliation; committed movements appear in
        inventory history.
      </p>
      <Link className="pm-teal-link" href="#stock-authority-title">
        Review stock authority
      </Link>
      {unavailable ? (
        <div role="alert">
          <p>POS observations could not load. Their status is unknown.</p>
          <Link className="pm-btn" href="/settings/purchasing#pos-shadow-heading">
            Reload observations
          </Link>
        </div>
      ) : (
        review?.revisions.map((r) => (
          <details
            key={r.observationId}
            data-source-id={r.connectionId}
            open={
              r.status !== 'observation' || r.lines.some((l) => l.status === 'mapping_required')
            }
          >
            <summary>
              {kindLabel[r.kind]} · {r.provider} ·{' '}
              {r.businessDate ?? r.occurredAt ?? 'Original date unknown'}
            </summary>
            {r.reason && <p role="status">{r.reason}</p>}
            <p>Received {r.ingestedAt}. This does not replace the original event date.</p>
            {r.lines.map((line) => (
              <div className="pm-home-row" key={line.id}>
                <div className="min-w-0 flex-1 break-words">
                  <strong>{line.label}</strong>
                  <p>
                    {line.catalogItemId ?? 'POS product unknown'} ·{' '}
                    {line.variantKey ?? 'Variant unknown'}
                  </p>
                  <p>
                    {line.status === 'mapping_required'
                      ? 'Exact mapping needed'
                      : 'Observation only'}
                    {line.reason ? ` — ${line.reason}` : ''}
                  </p>
                  <p>
                    Recorded quantity: {line.observedQuantity ?? 'unknown'}{' '}
                    {line.observedUnit ?? '(unit unknown)'}. Normalized change:{' '}
                    {line.quantityDelta ?? 'unknown'} {line.unit ?? '(unit unknown)'}.
                  </p>
                  <p>
                    {cutoverLabel[line.cutover]}. Authority:{' '}
                    {line.authority === 'undeclared'
                      ? 'not declared'
                      : line.authority === 'movement_derived'
                        ? 'movement derived'
                        : 'upstream count reconciled'}
                    .
                  </p>
                </div>
                {line.inventoryItemId && (
                  <Link className="pm-btn" href={`/inventory/${line.inventoryItemId}`}>
                    View item
                  </Link>
                )}
              </div>
            ))}
          </details>
        ))
      )}
    </section>
  );
}
