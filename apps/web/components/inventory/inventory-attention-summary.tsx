'use client';

import { useEffect, useRef, useState } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import { InventoryAttention } from '@/components/inventory/inventory-attention';
import type { InventoryAttentionRow } from '@/lib/inventory/attention';

/**
 * The one calm line that stands in for the attention list at the top of
 * Inventory.
 *
 * PM-427: the full "Needs attention" panel used to open the page — nineteen
 * rows of Buy suggestions above the user's own stock — so Inventory read as a
 * shopping prompt rather than a record of what you have. It was demoted to the
 * bottom of the page; now it is not on the page at all. This pill is the only
 * thing Inventory says about the work waiting, and clicking it opens the list
 * in a popover, so a page called Inventory shows inventory.
 *
 * It still obeys the rule that a problem is never shown without its next
 * action: the counts say what KIND of work is waiting (buy vs move), and one
 * click reaches the list where each row carries its own action. A healthy org
 * gets the reward state instead of a blank line.
 *
 * "Fully stocked" is a reward for a genuinely healthy org — an org tracking
 * nothing has nothing to buy or move either, which is not the same fact and
 * must not read as one (same conflation the dashboard subtitle fixes; see
 * `app/(app)/dashboard/subtitle.ts`). `trackedItems` distinguishes the two:
 * zero rows AND zero tracked items is an empty org (neutral, not green).
 */
export function InventoryAttentionSummary({
  rows,
  trackedItems,
  unconfiguredTargets = 0,
}: {
  rows: InventoryAttentionRow[];
  /** Count of active items the org tracks at all, org-wide (not filtered by
   * the page's current search/zone params) — the same records the reorder
   * board and item verdicts were built from. */
  trackedItems: number;
  unconfiguredTargets?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Same dismissal contract as the notification bell: click away or Escape.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (rows.length === 0) {
    if (trackedItems === 0) {
      return (
        <div className="inv-attention-bar is-empty">
          <span className="pm-pill">Empty</span>
          <span>Nothing tracked yet — add items to see what needs attention.</span>
        </div>
      );
    }
    if (unconfiguredTargets > 0)
      return (
        <div className="inv-attention-bar is-empty">
          <span className="pm-pill">Targets not configured</span>
          <span>Review suggested target levels to check stock coverage.</span>
        </div>
      );
    return (
      <div className="inv-attention-bar is-healthy">
        <span className="pm-pill is-pos">All good</span>
        <span>You&apos;re fully stocked — nothing to buy or move.</span>
      </div>
    );
  }

  const buys = rows.filter((row) => row.action === 'buy').length;
  const moves = rows.length - buys;
  // "3 to buy · 2 to move" — naming the split matters because a move is free and
  // a buy is not, and that is the whole point of the engine's verdict.
  const parts = [buys > 0 ? `${buys} to buy` : null, moves > 0 ? `${moves} to move` : null].filter(
    (part): part is string => part !== null,
  );

  return (
    <div className="inv-attention-wrap" ref={ref}>
      <button
        type="button"
        className={`inv-attention-bar ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <span>
          <strong>
            {rows.length === 1 ? '1 item needs' : `${rows.length} items need`} attention
          </strong>
          {parts.length > 0 ? (
            <span className="inv-attention-bar-split">{parts.join(' · ')}</span>
          ) : null}
        </span>
        <CaretDown className="inv-attention-bar-go" size={12} weight="bold" aria-hidden />
      </button>

      {open ? (
        <div className="inv-attention-pop">
          <InventoryAttention
            rows={rows}
            trackedItems={trackedItems}
            unconfiguredTargets={unconfiguredTargets}
            onNavigate={() => setOpen(false)}
          />
        </div>
      ) : null}
    </div>
  );
}
