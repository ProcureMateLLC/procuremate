'use client';

/**
 * Per-item "Removed by" breakdown (PM-266 Phase 4). Who's taken this item out of
 * stock — the accountability companion to the Timeline. Fetches the team's
 * `/api/inventory/[id]/attribution`; self-hides while loading, on error, or when
 * there's no out-flow to attribute, so the item page stays calm when there's
 * nothing to see.
 */

import { useEffect, useState } from 'react';
import { type Attribution, type PersonOutflow, sortByOutflow } from '@/lib/inventory/attribution';

export function RemovedByBreakdown({ itemId }: { itemId: string }) {
  const [fetched, setFetched] = useState<PersonOutflow[] | null>(null);
  // Guard an empty id: `/api/inventory//attribution` normalizes to
  // `/api/inventory/attribution`, which hits the [id] route with id="attribution"
  // (the source of the PM-280 Sentry error). Never fetch without a real id —
  // and the empty answer is DERIVED, not written back through the effect.
  const people = itemId ? fetched : [];

  useEffect(() => {
    if (!itemId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/inventory/${itemId}/attribution`, {
          cache: 'no-store',
          headers: { accept: 'application/json' },
        });
        if (!res.ok) {
          if (!cancelled) setFetched([]);
          return;
        }
        const body = (await res.json()) as { ok?: boolean; data?: unknown };
        const data = (body.ok ? body.data : body) as Attribution | null;
        if (!cancelled) {
          setFetched(Array.isArray(data?.byPerson) ? sortByOutflow(data.byPerson) : []);
        }
      } catch {
        if (!cancelled) setFetched([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  if (!people || people.length === 0) return null;

  return (
    <section className="pm-card is-white" style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 2 }}>Removed by</div>
      <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginBottom: 12 }}>
        Who&apos;s taken this item out of stock.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {people.map((p, i) => (
          <div
            key={p.actorName}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 0',
              borderTop: i > 0 ? '1px solid var(--pm-line-soft)' : 'none',
            }}
          >
            <span style={{ fontWeight: 600, color: 'var(--pm-ink)' }}>{p.actorName}</span>
            <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
              {p.outUnits}{' '}
              <span style={{ fontWeight: 500, color: 'var(--pm-ink-3)', fontSize: 12 }}>
                {p.outUnits === 1 ? 'unit' : 'units'}
              </span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
