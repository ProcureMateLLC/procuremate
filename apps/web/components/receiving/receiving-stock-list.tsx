'use client';

import { useState } from 'react';
import { PlaceControl } from './place-control';
import type { ReceivingStockItem, PlaceRoomOption } from '@/lib/receiving/deliveries-load';

/**
 * Stock currently sitting in Receiving. Receiving is a real holding location —
 * placing is optional, not a chore. Each item can be placed into a room now, or
 * kept here. "Keep here" collapses the item into a muted "staying" group for the
 * session so the list only surfaces what the user hasn't decided on yet (no
 * persisted state — a refresh simply shows everything again).
 */
export function ReceivingStockList({
  items,
  rooms,
}: {
  items: ReceivingStockItem[];
  rooms: PlaceRoomOption[];
}) {
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [showKept, setShowKept] = useState(false);

  const active = items.filter((i) => !kept.has(i.id));
  const keptItems = items.filter((i) => kept.has(i.id));

  function keep(id: string) {
    setKept((prev) => new Set(prev).add(id));
  }
  function unkeep(id: string) {
    setKept((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  return (
    <>
      {active.map((it) => (
        <div key={it.id} className="pm-home-row">
          <span style={{ flex: 1, minWidth: 0 }}>
            <span
              style={{ display: 'block', fontWeight: 800, fontSize: 17, color: 'var(--pm-ink)' }}
            >
              {it.name}
            </span>
            <span style={{ display: 'block', color: 'var(--pm-ink-3)', fontSize: 13.5 }}>
              {it.quantityOnHand} on hand
            </span>
          </span>
          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
              flex: '0 0 auto',
            }}
          >
            <PlaceControl itemId={it.id} quantity={it.quantityOnHand} rooms={rooms} />
            <button type="button" className="pm-btn" onClick={() => keep(it.id)}>
              Keep here
            </button>
          </div>
        </div>
      ))}

      {active.length === 0 && keptItems.length > 0 ? (
        <div className="pm-home-row">
          <span style={{ flex: 1, minWidth: 0, color: 'var(--pm-ink-3)', fontSize: 14 }}>
            Everything here is staying in Receiving for now.
          </span>
        </div>
      ) : null}

      {keptItems.length > 0 ? (
        <>
          <div className="pm-home-row" style={{ padding: '10px 0' }}>
            <button
              type="button"
              className="pm-btn"
              style={{ flex: '0 0 auto' }}
              onClick={() => setShowKept((s) => !s)}
              aria-expanded={showKept}
            >
              {keptItems.length} staying in Receiving {showKept ? '▲' : '▼'}
            </button>
          </div>

          {showKept
            ? keptItems.map((it) => (
                <div key={it.id} className="pm-home-row" style={{ opacity: 0.72 }}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span
                      style={{
                        display: 'block',
                        fontWeight: 700,
                        fontSize: 16,
                        color: 'var(--pm-ink)',
                      }}
                    >
                      {it.name}
                    </span>
                    <span style={{ display: 'block', color: 'var(--pm-ink-3)', fontSize: 13 }}>
                      {it.quantityOnHand} on hand · staying here
                    </span>
                  </span>
                  <button
                    type="button"
                    className="pm-btn"
                    style={{ flex: '0 0 auto' }}
                    onClick={() => unkeep(it.id)}
                  >
                    Place instead
                  </button>
                </div>
              ))
            : null}
        </>
      ) : null}
    </>
  );
}
