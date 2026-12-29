'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { useToast } from '@/components/ui/toast';
import { Spinner } from '@/components/ui/spinner';
import {
  requestTransfer,
  TransferNetworkError,
  type TransferRequest,
} from '@/lib/inventory/transfer-request';
import type { InventoryAttentionRow } from '@/lib/inventory/attention';

/**
 * The "Needs attention" list — every problem paired with an action that FINISHES
 * it, not one that navigates to where it could be finished.
 *
 * It no longer sits on the Inventory page: it is the content of the popover
 * behind the attention pill (`InventoryAttentionSummary`), so Inventory shows
 * stock and this shows up only when someone asks for it.
 *
 *  - A move is executed here, through the same `requestTransfer` the Buy board's
 *    Move tab calls. "Buy is the last resort, moving is the first" — the free fix
 *    should be the one that takes a single click.
 *  - A buy shows the best price on file before it asks for the click, and that
 *    click adds the product to the Restock cart (the `?cart=` deep link the shop
 *    already honours) rather than dropping the user on a detail page.
 */
export function InventoryAttention({
  rows,
  trackedItems,
  unconfiguredTargets = 0,
  onNavigate,
}: {
  rows: InventoryAttentionRow[];
  /** Count of active items the org tracks at all, org-wide. Zero rows reads
   * as "fully stocked" only when this is nonzero — an org tracking nothing
   * has nothing to buy or move either, which is a different fact. */
  trackedItems: number;
  unconfiguredTargets?: number;
  /** Fired when a row's action leaves the page — the popover closes behind it. */
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [moved, setMoved] = useState<Set<string>>(new Set());

  async function move(key: string, transfer: TransferRequest) {
    if (busy.has(key) || moved.has(key)) return;
    setBusy((prev) => new Set(prev).add(key));
    try {
      const outcome = await requestTransfer(transfer);
      if (!outcome.ok) {
        toast.error(outcome.message);
        return;
      }
      toast.success('Moved');
      setMoved((prev) => new Set(prev).add(key));
      // The board recomputes from live on-hand, so the row leaves on its own.
      router.refresh();
    } catch (err) {
      console.error('attention move failed', err);
      if (err instanceof TransferNetworkError) {
        // The request never left the device — a connection problem to retry,
        // not an app bug to page on.
        toast.error('Move failed — check your connection');
      } else {
        Sentry.captureException(err);
        toast.error('Move failed — please try again');
      }
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  return (
    <section
      className="inv-attention"
      id="inventory-attention"
      aria-labelledby="inventory-attention-title"
    >
      <div className="inv-attention-head">
        <div>
          <h2 id="inventory-attention-title">Needs attention</h2>
          <p>
            {rows.length === 0
              ? trackedItems === 0
                ? 'Nothing is tracked yet.'
                : 'Every room is stocked.'
              : 'Each problem is paired with its next action.'}
          </p>
        </div>
        {rows.length > 0 ? <span className="pm-pill is-warn">{rows.length}</span> : null}
      </div>
      {rows.length === 0 ? (
        trackedItems === 0 ? (
          <div className="inv-attention-empty">
            This inventory is empty — add items to start tracking.
          </div>
        ) : unconfiguredTargets > 0 ? (
          <div className="inv-attention-empty">
            Targets not configured — review suggested target levels in Inventory.
          </div>
        ) : (
          <div className="inv-attention-healthy">
            You&apos;re fully stocked — no moves or purchases needed.
          </div>
        )
      ) : (
        <div className="inv-attention-rows">
          {rows.map((row) => (
            <div key={row.key} className="inv-attention-row">
              <span className={`pm-pill ${row.action === 'move' ? 'is-violet' : 'is-err'}`}>
                {row.action === 'move' ? 'Move' : 'Buy'}
              </span>
              <div className="inv-attention-copy">
                <strong>{row.productName}</strong>
                <span>
                  {row.detail}
                  {row.buildingName ? ` · ${row.buildingName}` : ''}
                </span>
                {/* What the click is about to spend. Shown only when a real
                    verified price is on file — never a guess. */}
                {row.action === 'buy' && row.offer ? (
                  <span className="inv-attention-offer">
                    Best price: <strong>{row.offer.vendorName}</strong> · $
                    {row.offer.landedCost.toFixed(2)}/unit
                  </span>
                ) : null}
              </div>
              {row.action === 'move' && row.transfer ? (
                <button
                  type="button"
                  className="pm-btn is-sm is-violet"
                  onClick={() => void move(row.key, row.transfer!)}
                  disabled={busy.has(row.key) || moved.has(row.key)}
                >
                  {busy.has(row.key) ? (
                    <Spinner size="sm" tone="oncolor" label="Moving stock" />
                  ) : moved.has(row.key) ? (
                    'Moved'
                  ) : (
                    'Mark it moved'
                  )}
                </button>
              ) : (
                <Link
                  href={row.href}
                  className={`pm-btn is-sm ${row.action === 'move' ? 'is-violet' : 'is-primary'}`}
                  onClick={onNavigate}
                >
                  {row.actionLabel}
                </Link>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
