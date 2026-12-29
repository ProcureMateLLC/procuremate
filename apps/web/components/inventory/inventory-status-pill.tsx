'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import type { ItemStatus } from '@/lib/inventory/status';
import type { ItemVerdict } from '@/lib/inventory/reorder-engine';

type ExtendedStatus = ItemStatus | 'conflict' | 'needs_review';

interface Props {
  status: ExtendedStatus;
  /** Buy-board verdict: 'move' means a sibling room's surplus covers the shortfall. */
  verdict?: ItemVerdict;
  itemId: string;
}

export function InventoryStatusPill({ status, verdict, itemId }: Props) {
  const router = useRouter();
  const search = useSearchParams();

  if (status === 'conflict') {
    const next = new URLSearchParams(search.toString());
    next.set('conflict', itemId);
    return (
      <Link href={`?${next.toString()}`} className="pm-pill is-warn" scroll={false}>
        <span className="pm-dot" /> Conflict — Resolve
      </Link>
    );
  }
  if (status === 'needs_review') {
    // This pill only ever appears on a row with a pending BROWSER-camera
    // snapshot, so its action is that item's own evidence. Sending it to the
    // agent queue at /inventory/review would strand the row on a page that
    // lists a different pipeline and never mentions it.
    const next = new URLSearchParams(search.toString());
    next.set('review', itemId);
    next.set('detectionIndex', '0');
    return (
      <button
        type="button"
        className="pm-pill is-warn"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          router.push(`?${next.toString()}`, { scroll: false });
        }}
      >
        <span className="pm-dot" /> Needs review
      </button>
    );
  }

  // The board's actionable verdict comes first, so a row the engine flags for a
  // purchase or an internal move never reads as a calmer status pill — the pills
  // match the Critical/Low-stock counts and the dashboard cards (PM-251 / PM-252).
  // A 'restock' is a genuine facility shortage → Critical; a 'move' means a sibling
  // room's surplus covers the shortfall → an internal transfer (violet).
  if (verdict === 'restock') {
    return (
      <span className="pm-pill is-err">
        <span className="pm-dot" /> Critical
      </span>
    );
  }
  if (verdict === 'move') {
    return (
      <span className="pm-pill is-violet">
        <span className="pm-dot" /> Move
      </span>
    );
  }
  if (status === 'running_low') {
    return (
      <span className="pm-pill is-err">
        <span className="pm-dot" /> Critical
      </span>
    );
  }
  if (status === 'getting_low') {
    return (
      <span className="pm-pill is-warn">
        <span className="pm-dot" /> Low
      </span>
    );
  }
  if (status === 'overstocked' || status === 'plenty') {
    return (
      <span className="pm-pill is-pos">
        <span className="pm-dot" /> Good
      </span>
    );
  }
  // No reorder point set — unmeasured, so no judgement: a calm neutral pill
  // (bare .pm-pill grey), never Critical/Low/Good (PM-432).
  if (status === 'no_target') {
    return (
      <span className="pm-pill">
        <span className="pm-dot" /> No target
      </span>
    );
  }
  return (
    <span className="pm-pill is-warn">
      <span className="pm-dot" /> Help me
    </span>
  );
}
