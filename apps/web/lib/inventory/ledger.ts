/**
 * Shared stock-ledger primitives (PM-268 Phase 1, pure). ONE implementation of
 * the running-balance walk and the event classification/suspicion rules, used by
 * both activity surfaces:
 *
 *   - the per-item timeline (`lib/inventory/build-timeline.ts`), and
 *   - the org-wide Changes view (`lib/history/changes.ts`).
 *
 * Before this module each surface carried its own copy of the balance walk —
 * the extraction `build-timeline.ts` assigned to PM-268.
 *
 * Invariant the callers must preserve: the balance walk has to see EVERY raw
 * change — including BOTH legs of a transfer — before any display-layer folding
 * (the history view collapses the two legs into one row AFTER balances are
 * computed; collapse itself stays in `lib/history/changes.ts` because a
 * per-item view never needs it).
 */

import type { TimelineEventType } from './timeline';
import { parseRoomQrNote } from './change-note';

export interface LedgerDelta {
  /** Balance bucket (inventory item id). Null = orphaned change: zero anchor, no carry. */
  itemKey: string | null;
  /** Signed quantity change. */
  delta: number;
}

export interface BalanceSpan {
  before: number;
  after: number;
}

/**
 * Reconstruct before/after balances for a NEWEST-FIRST list of changes by
 * walking backward from each item's current on-hand anchor: each row's "after"
 * is the anchor (or the previous — newer — row's "before"), and its "before" is
 * `after − delta`. Returns spans aligned by index with the input rows.
 */
export function computeRunningBalances(
  rows: readonly LedgerDelta[],
  onHandFor: (itemKey: string | null) => number,
): BalanceSpan[] {
  const runningAfter = new Map<string, number>();
  return rows.map((r) => {
    const after = r.itemKey
      ? runningAfter.has(r.itemKey)
        ? runningAfter.get(r.itemKey)!
        : onHandFor(r.itemKey)
      : onHandFor(null);
    const before = after - r.delta;
    if (r.itemKey) runningAfter.set(r.itemKey, before);
    return { before, after };
  });
}

const RECEIVED_SOURCES = new Set(['vendor_delivery', 'purchased', 'grant_funded', 'donated']);
const RETURN_SOURCES = new Set(['customer_return', 'return']);

/**
 * Map a raw change (source + signed delta + transfer link) onto the timeline event
 * vocabulary. `note` is optional: when present, an attributed guest room-QR pull is
 * read as consumption rather than an unexplained manual write-down that `isSuspicious`
 * would flag as possible shrinkage.
 */
export function classifyLedgerEvent(
  source: string | null,
  delta: number,
  transferId: string | null,
  note?: string | null,
): TimelineEventType {
  if (transferId) return delta >= 0 ? 'transfer_in' : 'transfer_out';
  if (parseRoomQrNote(note)?.action === 'consume') return 'consumed';
  switch (source) {
    case 'waste':
      return 'waste';
    case 'sample':
      return 'sample';
    case 'kitchen_use':
      return 'consumed';
    case 'manual':
    case 'camera':
      return 'adjusted';
    default:
      if (source && (RECEIVED_SOURCES.has(source) || RETURN_SOURCES.has(source))) return 'received';
      return delta >= 0 ? 'received' : 'adjusted';
  }
}

/** Waste, variance, and unexplained write-downs read as possible shrinkage. */
export function isSuspicious(type: TimelineEventType, delta: number): boolean {
  if (type === 'waste' || type === 'variance') return true;
  if (type === 'adjusted' && delta < 0) return true;
  return false;
}
