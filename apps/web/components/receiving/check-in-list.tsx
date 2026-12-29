'use client';

import { useState } from 'react';
import { CheckInDialog, type DraftLine } from './check-in-dialog';
import type { DeliveryToCheckIn } from '@/lib/receiving/deliveries-load';

let dk = 0;

/**
 * The "Deliveries to check in" list on Receiving. Shows awaiting-receipt orders
 * (each opens the check-in dialog pre-filled with its expected item) and a
 * "Log a delivery" button for anything that arrived without a tracked order.
 * Check-in stocks into Receiving and reconciles a matched order — it no longer
 * routes through the invoice review screen.
 */
export function CheckInList({ deliveries }: { deliveries: DeliveryToCheckIn[] }) {
  const [open, setOpen] = useState(false);
  const [prefill, setPrefill] = useState<DraftLine[] | undefined>(undefined);

  function logDelivery() {
    setPrefill(undefined);
    setOpen(true);
  }

  function checkInOrder(d: DeliveryToCheckIn) {
    setPrefill([
      {
        key: `d${++dk}`,
        mode: 'existing',
        inventoryItemId: d.inventoryItemId,
        displayName: d.name,
        quantity: d.expectedQty ?? 1,
      },
    ]);
    setOpen(true);
  }

  return (
    <>
      <div className="pm-home-row" style={{ padding: '10px 0' }}>
        <span style={{ flex: 1, minWidth: 0, fontWeight: 700, color: 'var(--pm-ink-2)' }}>
          {deliveries.length > 0 ? 'Orders waiting to arrive' : 'No orders waiting'}
        </span>
        <button
          type="button"
          className="pm-btn is-aqua"
          style={{ flex: '0 0 auto' }}
          onClick={logDelivery}
        >
          Log a delivery
        </button>
      </div>

      {deliveries.map((d) => (
        <div key={d.recId} className="pm-home-row">
          <span style={{ flex: 1, minWidth: 0 }}>
            <span
              style={{ display: 'block', fontWeight: 800, fontSize: 17, color: 'var(--pm-ink)' }}
            >
              {d.name}
            </span>
            {d.selectedDescription ? (
              <span className="pm-muted">{d.selectedDescription}</span>
            ) : null}
            <span style={{ display: 'block', color: 'var(--pm-ink-3)', fontSize: 13.5 }}>
              {d.expectedQty != null ? `Expected ${d.expectedQty}` : 'Awaiting receipt'}
            </span>
          </span>
          <button
            type="button"
            className="pm-btn is-aqua"
            style={{ flex: '0 0 auto' }}
            onClick={() => checkInOrder(d)}
          >
            Check in
          </button>
        </div>
      ))}

      <CheckInDialog open={open} onClose={() => setOpen(false)} prefill={prefill} />
    </>
  );
}
