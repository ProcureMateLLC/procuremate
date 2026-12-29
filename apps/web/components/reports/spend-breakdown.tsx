import { formatSpendMoney, type SpendBucket, type SpendMetrics } from '@/lib/reports/spend-metrics';
import { spendCoverage, spendEmptyState } from '@/lib/reports/spend-report';

export function SpendBreakdown({
  metrics,
  title,
  dimension = 'total',
  evidence = false,
  labels = {},
}: {
  metrics: SpendMetrics;
  title: string;
  dimension?: SpendBucket['dimension'];
  evidence?: boolean;
  labels?: Record<string, string>;
}) {
  const rows = metrics.buckets.filter((bucket) => bucket.dimension === dimension);
  const query = new URLSearchParams({
    request: JSON.stringify({ ...metrics.request, cursor: null }),
    format: 'csv',
  });
  return (
    <section className="pm-home-card rep-spend-section" aria-label={title}>
      <h2 className="pm-seclab">{title}</h2>
      {rows.length ? (
        <ul className="rep-vlist rep-spend-list">
          {rows.map((row) => (
            <li
              className="pm-home-row rep-spend-row"
              key={`${row.key}:${row.currency}:${row.exponent}`}
            >
              <div>
                <strong>
                  {dimension === 'total'
                    ? row.currency
                    : row.key !== null
                      ? (labels[row.key] ?? row.label)
                      : row.label}
                </strong>
                <p className="pm-type-callout mt-2 text-ink-2">
                  {row.factCount} verified {row.factCount === 1 ? 'fact' : 'facts'}
                  {row.unknownQuantityCount
                    ? ` · ${row.unknownQuantityCount} ${row.unknownQuantityCount === 1 ? 'quantity' : 'quantities'} unknown`
                    : ''}
                </p>
              </div>
              <div>
                <strong>{formatSpendMoney(row)}</strong>
                {row.amountMinor === null ? (
                  <p className="pm-type-callout mt-2 text-ink-2">
                    Known portion: {formatSpendMoney({ ...row, amountMinor: row.knownMinor })}
                  </p>
                ) : null}
                {row.unallocatedMinor !== null && row.unallocatedMinor !== '0' ? (
                  <p className="pm-type-callout mt-2 text-ink-2">
                    Not allocated to document lines:{' '}
                    {formatSpendMoney({ ...row, amountMinor: row.unallocatedMinor })}
                  </p>
                ) : null}
                {row.unallocatedMinor === null ? (
                  <p className="pm-type-callout mt-2 text-ink-2">
                    Document allocation is unknown for this basis.
                  </p>
                ) : null}
                {row.unmatchedMinor !== null && row.unmatchedMinor !== '0' ? (
                  <p className="pm-type-callout mt-2 text-ink-2">
                    Not linked to a purchase:{' '}
                    {formatSpendMoney({ ...row, amountMinor: row.unmatchedMinor })}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pm-type-callout mt-2 text-ink-2">{spendEmptyState(metrics)}</p>
      )}
      {evidence ? (
        <>
          <p className="pm-type-callout mt-2 text-ink-2">{spendCoverage(metrics)}</p>
          <p className="pm-type-callout mt-2 text-ink-2">
            {metrics.request.start} through {metrics.request.end} (end excluded),{' '}
            {metrics.request.timezone}.{' '}
            {metrics.view === 'purchase'
              ? 'Purchase date; gross amount.'
              : metrics.view === 'cash'
                ? 'Payment date; cash amount.'
                : 'Order date; remaining gross commitment.'}{' '}
            Room and building filters use the current item allocation.
          </p>
          <a className="pm-teal-link" href={`/api/reports/spend-v1?${query}`}>
            Download all contributing facts (CSV)
          </a>
          <details>
            <summary>View contributing facts ({metrics.coverage.factCount})</summary>
            <ul className="rep-vlist rep-spend-list">
              {metrics.facts.map((fact) => (
                <li className="pm-home-row rep-spend-row" key={fact.id}>
                  <div>
                    <strong>
                      {fact.itemName ?? fact.supplier ?? 'Unallocated purchase evidence'}
                    </strong>
                    <p className="pm-type-callout mt-2 text-ink-2">
                      {fact.effectiveDate} · {fact.measureKind.replaceAll('_', ' ')} ·{' '}
                      {fact.quantity ?? 'Quantity unknown'} {fact.unit ?? ''}
                    </p>
                  </div>
                  <strong>{formatSpendMoney(fact)}</strong>
                </li>
              ))}
            </ul>
            {metrics.next ? (
              <p className="pm-type-callout mt-2 text-ink-2">
                Showing the first {metrics.facts.length} facts. The CSV includes the complete
                matching record.
              </p>
            ) : null}
          </details>
        </>
      ) : null}
    </section>
  );
}
