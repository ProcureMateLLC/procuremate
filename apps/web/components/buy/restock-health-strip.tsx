'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import type { RestockHealth } from '@/lib/buy/restock-health';

export function RestockHealthStrip({
  health,
  canDecide,
  evidenceHref,
}: {
  health: RestockHealth;
  canDecide: boolean;
  evidenceHref: string;
}) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const retrying = useRef(false);
  useEffect(() => {
    if (retrying.current && !health.plansUnavailable) {
      retrying.current = false;
      heading.current?.focus({ preventScroll: true });
    }
  }, [health.plansUnavailable]);
  return (
    <section className="pm-home-card rep-spend-section" aria-label="Stock and planning status">
      <h2 className="pm-seclab" tabIndex={-1} ref={heading}>
        Stock and planning
      </h2>
      <p>
        {health.productCount === null
          ? 'Product count unavailable'
          : `${health.productCount} ${health.productCount === 1 ? 'product' : 'products'} tracked · ${health.measuredCount} with targets in every room`}
      </p>
      {health.plansUnavailable ? (
        <p role="status">
          Plans unavailable. Check recorded stock before ordering.{' '}
          <button
            className="pm-teal-link"
            type="button"
            onClick={() => {
              retrying.current = true;
              router.refresh();
            }}
          >
            Retry plans
          </button>
        </p>
      ) : null}
      {health.countChecks.length > 0 ? (
        <div>
          <p className="pm-pill is-warn">Counts need checking</p>
          <ul>
            {health.countChecks.slice(0, 3).map((r) => (
              <li key={r.itemId}>
                <Link className="pm-teal-link" href={`/inventory/${r.itemId}`}>
                  Verify count: {r.name}
                </Link>
              </li>
            ))}
          </ul>
          {health.countChecks.length > 3 ? (
            <details>
              <summary>{health.countChecks.length - 3} more counts to check</summary>
              <ul>
                {health.countChecks.slice(3).map((r) => (
                  <li key={r.itemId}>
                    <Link className="pm-teal-link" href={`/inventory/${r.itemId}`}>
                      Verify count: {r.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
      {health.missingTargets.length > 0 ? (
        <p>
          {health.missingTargets.length} room{' '}
          {health.missingTargets.length === 1 ? 'item has' : 'items have'} no target.{' '}
          <Link className="pm-teal-link" href={`/inventory/${health.missingTargets[0]!.itemId}`}>
            {canDecide ? 'Set targets' : 'View item targets'}
          </Link>
          {!canDecide ? ' · An owner or manager can set targets.' : ''}
        </p>
      ) : null}
      {health.limitedHistoryCount > 0 ? (
        <p>
          Order dates need more reliable usage history for {health.limitedHistoryCount}{' '}
          {health.limitedHistoryCount === 1 ? 'product' : 'products'}.{' '}
          <Link className="pm-teal-link" href={evidenceHref} scroll={false}>
            Review item evidence
          </Link>
        </p>
      ) : null}
      {health.moveCount > 0 ? (
        <p>
          <Link className="pm-teal-link" href="/buy?tab=move">
            Move stock between rooms
          </Link>{' '}
          before buying more.
        </p>
      ) : null}
    </section>
  );
}
