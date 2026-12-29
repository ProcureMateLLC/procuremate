'use client';
import { useState } from 'react';
import {
  spendMetricsSchema,
  formatSpendMoney,
  type SpendMetrics,
} from '@/lib/reports/spend-metrics';
import { spendCoverage, spendTotals } from '@/lib/reports/spend-report';
import { spendScopeHref } from '@/lib/reports/spend-scope';
import { track } from '@/lib/analytics/track';
import type { SpendExplorerData } from '@/lib/reports/spend-explorer-load';
import { SpendBreakdown } from './spend-breakdown';
import { SpendEvidence } from './spend-evidence';
import { PendingPurchases } from './purchasing-summary';

export function SpendFacts({ metrics, canReview }: { metrics: SpendMetrics; canReview: boolean }) {
  const [rows, setRows] = useState(metrics.facts.map((fact) => ({ fact, scope: metrics.request }))),
    [next, setNext] = useState(metrics.next),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [stale, setStale] = useState(false);
  async function more() {
    if (!next || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        '/api/reports/spend-v1?' +
          new URLSearchParams({
            request: JSON.stringify({ ...metrics.request, cursor: next }),
          }).toString(),
        { cache: 'no-store' },
      );
      const body = (await response.json()) as {
        ok?: boolean;
        data?: unknown;
        error?: { message?: string; code?: string };
      };
      if (!response.ok || !body.ok) {
        if (body.error?.code === 'snapshot_changed') setStale(true);
        throw new Error(body.error?.message ?? 'More facts could not be loaded.');
      }
      const page = spendMetricsSchema.parse(body.data);
      if (
        page.fingerprint !== metrics.fingerprint ||
        page.facts.some((f) => rows.some((r) => r.fact.id === f.id))
      ) {
        setStale(true);
        throw new Error('Spend changed. Reload the report.');
      }
      setRows((current) => [
        ...current,
        ...page.facts.map((fact) => ({ fact, scope: page.request })),
      ]);
      setNext(page.next);
      track('spend_facts_page_loaded', { count: page.facts.length, view: metrics.view });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'More facts could not be loaded.');
    } finally {
      setBusy(false);
    }
  }
  const csv =
    '/api/reports/spend-v1?' +
    new URLSearchParams({
      request: JSON.stringify({ ...metrics.request, cursor: null }),
      format: 'csv',
    }).toString();
  return (
    <div className="rep-spend-section">
      <p className="pm-type-callout mt-2 text-ink-2">{spendCoverage(metrics)}</p>
      <a
        className="pm-teal-link"
        href={csv}
        onClick={() =>
          track('spend_export_requested', { view: metrics.view, count: metrics.coverage.factCount })
        }
      >
        Download{' '}
        {metrics.view === 'purchase'
          ? 'purchases'
          : metrics.view === 'cash'
            ? 'payments'
            : 'commitments'}{' '}
        (CSV)
      </a>
      <details>
        <summary>
          Contributing {metrics.view} facts ({metrics.coverage.factCount})
        </summary>
        <ul className="rep-spend-list">
          {rows.map(({ fact, scope }) => (
            <li key={fact.id} className="rep-spend-fact">
              <div className="rep-spend-row">
                <div>
                  <strong>{fact.itemName ?? fact.supplier ?? 'Unallocated expense'}</strong>
                  <p>
                    {fact.effectiveDate} · {fact.measureKind.replaceAll('_', ' ')} ·{' '}
                    {fact.quantity ?? 'Quantity unknown'} {fact.unit ?? ''}
                  </p>
                  <p className="pm-type-callout mt-2 text-ink-2">
                    Supplier: {fact.supplier ?? 'Unknown'}
                  </p>
                  <p className="pm-type-callout mt-2 text-ink-2">
                    {fact.buyerId ? 'Known buyer' : 'Team / buyer unknown'} ·{' '}
                    {fact.productId ? 'Exact product assigned' : 'Product unallocated'}
                  </p>
                </div>
                <strong>{formatSpendMoney(fact)}</strong>
              </div>
              {fact.productId ? (
                <a className="pm-teal-link" href={spendScopeHref(metrics.request, fact.productId)}>
                  This product’s spend in the same period
                </a>
              ) : null}
              {canReview ? (
                <SpendEvidence fact={fact} scope={scope} />
              ) : fact.productId === null ? (
                <p className="pm-type-callout mt-2 text-ink-2">
                  This expense stays in the total. Ask an owner or manager to review its source and
                  allocation.
                </p>
              ) : null}
            </li>
          ))}
        </ul>
        <p role="status">
          Showing {rows.length} of {metrics.coverage.factCount} facts.
        </p>
        {error ? <p role="alert">{error}</p> : null}
        {stale ? (
          <a className="pm-btn" href={spendScopeHref(metrics.request)}>
            Reload report
          </a>
        ) : next ? (
          <button type="button" className="pm-btn" disabled={busy} onClick={() => void more()}>
            {busy ? 'Loading…' : 'Load more facts'}
          </button>
        ) : null}
      </details>
    </div>
  );
}
export function SpendExplorer({ data }: { data: SpendExplorerData }) {
  return (
    <>
      <p className="pm-type-callout mt-2 text-ink-2">
        {data.scope.start} through {data.scope.end} (end excluded), {data.scope.timezone}.{' '}
        {data.scope.amountBasis === 'gross' ? 'Gross purchase amount' : 'Merchandise net'}.
        Room/building scope uses current item allocation.
      </p>
      <SpendBreakdown metrics={data.current} title="Captured spend in this scope" />
      <SpendFacts
        key={data.current.fingerprint}
        metrics={data.current}
        canReview={data.canReview}
      />
      <SpendBreakdown metrics={data.current} title="By supplier" dimension="supplier" />
      <SpendBreakdown metrics={data.current} title="By exact product" dimension="product" />
      <SpendBreakdown metrics={data.current} title="By category" dimension="category" />
      <SpendBreakdown metrics={data.current} title="By month" dimension="month" />
      <SpendBreakdown
        metrics={data.current}
        title="By buyer"
        dimension="buyer"
        labels={Object.fromEntries(data.options.buyers.map((b) => [b.value, b.label]))}
      />
      <PendingPurchases pending={data.pending} canReview={data.canReview} />
      <p className="pm-type-callout mt-2 text-ink-2">
        Payments and order commitments overlap with purchases. Do not add these views together.
        Payments use their payment dates; totals here do not establish whether each purchase is
        paid. Purchase and payment evidence do not confirm stock received.
      </p>
      <SpendBreakdown
        metrics={data.cash}
        title="Recorded payments less refunds in this payment-date window"
      />
      <SpendFacts key={data.cash.fingerprint} metrics={data.cash} canReview={data.canReview} />
      <SpendBreakdown
        metrics={data.commitments}
        title="Remaining commitments on orders from this window"
      />
      <SpendFacts
        key={data.commitments.fingerprint}
        metrics={data.commitments}
        canReview={data.canReview}
      />
      {spendTotals(data.current).some((b) => b.unknownAmountCount > 0) ? (
        <p className="pm-type-callout mt-2 text-ink-2">
          Known portions are shown above; unknown amounts are never counted as zero.
        </p>
      ) : null}
    </>
  );
}
