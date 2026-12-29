import type { ReorderByView } from '@/lib/buy-agent/reorder-by';

/**
 * What a reorder-by date rests on (PM-539): usage, stock, delivery time, orders
 * on the way, and how rough the estimate is. No hooks and no 'use client', so the
 * Buy card (client) and the item page (server) render the same list from the
 * same view.
 */
export function ReorderByEvidenceList({ view }: { view: ReorderByView }) {
  return (
    <>
      <dl className="reorder-by-evidence">
        {view.rows.map((row) => (
          <div key={row.label} className="pm-kv">
            <dt className="pm-kv-k">{row.label}</dt>
            <dd className="pm-kv-v">{row.value}</dd>
          </div>
        ))}
      </dl>
      {view.footnote ? <p className="reorder-by-note">{view.footnote}</p> : null}
    </>
  );
}
