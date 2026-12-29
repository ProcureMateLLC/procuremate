/**
 * Per-item activity timeline producer (PM-266 Phase 1, pure). Turns an item's
 * stock-change ledger, lifecycle status changes, and receiving variances into the
 * newest-first `TimelineEvent[]` the `GET /api/inventory/[id]/timeline` route
 * returns. The wire shape + all presentation helpers live in
 * `lib/inventory/timeline.ts` (frozen by PR #290); this file only builds the data.
 *
 * Balance reconstruction and event classification are the SHARED ledger
 * primitives (`lib/inventory/ledger.ts`, extracted under PM-268) — the same
 * implementation the org-wide Changes view uses. A per-item view doesn't need
 * that view's transfer-collapse (each transfer touches this item exactly once),
 * and it additionally carries the actor/note/lifecycle/variance the history
 * view model drops.
 *
 * Supabase-free so classification + balance + merge are unit-tested directly; the
 * loader joins user/room names and supplies plain rows.
 */

import type { AutomaticChange, TimelineEvent } from './timeline';
import { computeRunningBalances, classifyLedgerEvent, isSuspicious } from './ledger';

export interface TimelineChangeRow {
  id: string;
  createdAt: string; // ISO
  delta: number; // signed
  source: string | null;
  actorName: string | null;
  roomName: string | null;
  note: string | null;
  /** Set when this change is one leg of a transfer. */
  transferId: string | null;
  /** Set when this change is the correction that undid another (PM-451). */
  undoOfChangeId: string | null;
  /** Set only on a camera change no person approved (PM-497). */
  automatic?: AutomaticChange;
}

export interface TimelineLifecycleRow {
  id: string;
  at: string; // ISO
  note: string; // e.g. "Approved by Casey", "Marked purchased"
  actorName: string | null;
}

export interface TimelineVarianceRow {
  id: string;
  at: string; // ISO
  expected: number;
  observed: number;
  note: string | null;
}

export interface BuildItemTimelineArgs {
  /** Newest-first inventory_changes for this item. */
  changes: TimelineChangeRow[];
  /** Lifecycle status changes (approved / purchased / received …) as quiet rows. */
  lifecycle: TimelineLifecycleRow[];
  /** Receiving variances surfaced inline. */
  variances: TimelineVarianceRow[];
  /** Current on-hand — the anchor for balance reconstruction. */
  onHand: number;
}

/**
 * The one predicate for "would `undo_inventory_change` accept this?" (PM-451).
 * The RPC refuses a correction, a transfer leg, an already-undone change, a
 * positive delta whose reversal would take the row below zero
 * (`conflict: removal exceeds quantity on hand`), and a zero delta — the
 * History marker `merge_inventory_skus` writes, whose reversal
 * `apply_inventory_change` rejects as a non-change. It re-checks every clause
 * under a row lock — this is only what a surface is allowed to OFFER, so any
 * surface offering undo derives it here rather than restating the rule.
 */
export function isUndoableChange(input: {
  source: string | null;
  transferId: string | null;
  delta: number;
  onHand: number;
  alreadyUndone: boolean;
}): boolean {
  return (
    input.source !== 'correction' &&
    input.transferId === null &&
    !input.alreadyUndone &&
    !(input.delta > 0 && input.onHand < input.delta) &&
    input.delta !== 0
  );
}

export function buildItemTimeline(args: BuildItemTimelineArgs): TimelineEvent[] {
  const { changes, lifecycle, variances, onHand } = args;

  // Newest-first, then the shared walk carries each "before" down to the next
  // older change from the on-hand anchor (single item ⇒ one balance bucket).
  const ordered = [...changes].sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
  );
  const spans = computeRunningBalances(
    ordered.map((c) => ({ itemKey: 'item', delta: c.delta })),
    () => onHand,
  );
  // Which changes a later correction already reversed — one of the four
  // clauses `isUndoableChange` answers with.
  const undone = new Set(
    ordered.flatMap((c) => (c.undoOfChangeId === null ? [] : [c.undoOfChangeId])),
  );
  const events: TimelineEvent[] = ordered.map((c, i) => {
    const type = classifyLedgerEvent(c.source, c.delta, c.transferId, c.note);
    return {
      id: c.id,
      at: c.createdAt,
      type,
      delta: c.delta,
      before: spans[i]!.before,
      after: spans[i]!.after,
      source: c.source,
      actorName: c.actorName,
      roomName: c.roomName,
      note: c.note,
      flagged: isSuspicious(type, c.delta),
      undoable: isUndoableChange({
        source: c.source,
        transferId: c.transferId,
        delta: c.delta,
        onHand,
        alreadyUndone: undone.has(c.id),
      }),
      ...(c.automatic ? { automatic: c.automatic } : {}),
    };
  });

  for (const l of lifecycle) {
    events.push({
      id: l.id,
      at: l.at,
      type: 'lifecycle',
      delta: 0,
      before: 0,
      after: 0,
      source: null,
      actorName: l.actorName,
      roomName: null,
      note: l.note,
      flagged: false,
      undoable: false,
    });
  }

  for (const v of variances) {
    events.push({
      id: v.id,
      at: v.at,
      type: 'variance',
      delta: 0,
      before: 0,
      after: 0,
      source: null,
      actorName: null,
      roomName: null,
      note: v.note ?? `Expected ${v.expected}, received ${v.observed}`,
      flagged: true,
      undoable: false,
    });
  }

  return events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
