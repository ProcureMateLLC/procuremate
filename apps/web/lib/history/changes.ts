/**
 * Changes-tab view model (Location System v2 §3.4). A transfer used to show up as
 * two confusing rows (−N off the source item, +N onto the destination item). Now
 * the two balance rows are linked to one `transfers` event via transfer_id, so we
 * COLLAPSE each linked pair into a single row: "item · qty · from → to · Transfer".
 * Plain adjustments and added/removed rows are untouched.
 *
 * Pure + Supabase-free so the collapse + filter logic is unit-tested directly; the
 * page passes raw rows in and renders what comes out.
 */

import { computeRunningBalances } from '@/lib/inventory/ledger';

export interface RawChange {
  id: string;
  inventory_item_id: string | null;
  quantity_delta: number;
  source: string | null;
  created_at: string;
  transfer_id: string | null;
  created_by?: string | null;
  /** Raw `inventory_changes.notes`; a room-QR guest pull stamps its `{kind:'room_qr'}`
   *  proof here so downstream event classification can tell a consume from an
   *  unexplained write-down. Optional: most callers don't need it. */
  notes?: string | null;
  /** Evidence FKs — the webcam capture / agent inference that produced this
   *  change. Optional: only the Activity detail view selects them. */
  camera_event_id?: string | null;
  inference_result_id?: string | null;
  /** Set on a correction row: the change it reverses (PM-451). */
  undo_of_change_id?: string | null;
}

export interface RawTransfer {
  id: string;
  display_name: string;
  quantity: number;
  from_room_id: string | null;
  to_room_id: string | null;
  created_at: string;
  created_by?: string | null;
}

export interface RawCameraInfo {
  id: string;
  captured_at: string;
  room_id: string | null;
  detail: string;
  /** Snapshot columns off `inference_results`, for the event detail view. */
  thumbnail_url?: string | null;
  thumbnail_path?: string | null;
}

export interface ItemMeta {
  name: string;
  roomId: string | null;
}

interface ChangeRowBase {
  id: string;
  createdAt: string;
}

export type ChangeRow =
  | (ChangeRowBase & {
      kind: 'change';
      itemId: string | null;
      name: string;
      delta: number;
      before: number;
      after: number;
      source: string | null;
      /** Passed through from `RawChange.notes` so event classification can read a
       *  room-QR consume proof; undefined when the loader didn't select notes. */
      note?: string | null;
      actorId?: string | null;
      actorName?: string | null;
      roomId: string | null;
      /** Evidence FKs carried through for the detail view (newest row of a
       *  grouped burst wins — see groupChangeRows). */
      cameraEventId?: string | null;
      inferenceResultId?: string | null;
      /** Set on a correction row: the change it reverses (PM-451). */
      undoOfChangeId?: string | null;
      /** Set when a later correction reversed this row (PM-451). */
      undoneByChangeId?: string | null;
      /**
       * How many raw changes this row represents. >1 means a burst of same-item,
       * same-source edits was collapsed (see groupChangeRows); the delta is the
       * net of the run and before→after spans the whole run.
       */
      count?: number;
      /**
       * Every raw change id folded into this row (only set once grouping merges
       * a burst). Undo reverses each of these — reversing only the surviving id
       * would silently leave the rest of the burst applied.
       */
      rawChangeIds?: string[];
    })
  | (ChangeRowBase & {
      kind: 'transfer';
      name: string;
      quantity: number;
      fromRoomId: string | null;
      toRoomId: string | null;
      fromRoomName: string;
      toRoomName: string;
      actorId?: string | null;
      actorName?: string | null;
    })
  | (ChangeRowBase & {
      kind: 'camera_info';
      name: string;
      detail: string;
      source: 'camera';
      roomId: string | null;
      actorId: null;
      actorName: null;
      thumbnailUrl?: string | null;
      thumbnailPath?: string | null;
    });

export interface BuildArgs {
  /** Newest-first inventory_changes (the page fetches DESC by created_at). */
  changes: RawChange[];
  /** Transfer events keyed for collapse. */
  transfers: RawTransfer[];
  /** item id → { name, roomId } for naming + the location filter. */
  itemMeta: Map<string, ItemMeta>;
  /** room id → name, for transfer from/to labels. */
  roomNames: Map<string, string>;
  /** item id → current on-hand, the anchor for balance reconstruction. */
  onHand: Map<string, number>;
  /** user id → display name, for the "who" chip. Missing/null → null actorName. */
  actorNames?: Map<string, string>;
  /** Informational camera observations that never change inventory. */
  cameraEvents?: RawCameraInfo[];
}

/**
 * Collapse transfer pairs and reconstruct before/after balances. Balance math runs
 * over EVERY change (including the two transfer rows) so the running balance stays
 * correct; the transfer rows are then folded into one display row each. The walk
 * itself is the shared ledger primitive (`lib/inventory/ledger.ts`, PM-268) —
 * the same implementation the per-item timeline uses.
 */
export function buildChangeRows(args: BuildArgs): ChangeRow[] {
  const { changes, transfers, itemMeta, roomNames, onHand } = args;
  const actorNames = args.actorNames ?? new Map<string, string>();
  const transferById = new Map(transfers.map((t) => [t.id, t]));

  // Reconstruct balances newest→oldest over ALL rows (transfer legs included),
  // BEFORE the display fold below drops one leg of each pair.
  const spans = computeRunningBalances(
    changes.map((c) => ({ itemKey: c.inventory_item_id, delta: c.quantity_delta })),
    (key) => (key ? (onHand.get(key) ?? 0) : 0),
  );

  // correction → original linkage, both directions, so a reversed row can say
  // so and a correction can point at what it reversed (PM-451).
  const undoneBy = new Map<string, string>();
  for (const c of changes) {
    if (c.undo_of_change_id) undoneBy.set(c.undo_of_change_id, c.id);
  }

  const rows: ChangeRow[] = [];
  const seenTransfer = new Set<string>();

  for (const [i, c] of changes.entries()) {
    const itemId = c.inventory_item_id;
    const { before, after } = spans[i]!;

    if (c.transfer_id) {
      // Fold both linked rows into one transfer row, emitted once (at the first —
      // i.e. newest — linked row we encounter so ordering stays DESC).
      if (seenTransfer.has(c.transfer_id)) continue;
      seenTransfer.add(c.transfer_id);
      const t = transferById.get(c.transfer_id);
      if (!t) continue;
      rows.push({
        kind: 'transfer',
        id: t.id,
        createdAt: t.created_at,
        name: t.display_name,
        quantity: t.quantity,
        fromRoomId: t.from_room_id,
        toRoomId: t.to_room_id,
        fromRoomName: t.from_room_id ? (roomNames.get(t.from_room_id) ?? '—') : '—',
        toRoomName: t.to_room_id ? (roomNames.get(t.to_room_id) ?? '—') : '—',
        actorId: t.created_by ?? null,
        actorName: t.created_by ? (actorNames.get(t.created_by) ?? null) : null,
      });
      continue;
    }

    rows.push({
      kind: 'change',
      id: c.id,
      createdAt: c.created_at,
      itemId,
      name: itemId ? (itemMeta.get(itemId)?.name ?? '—') : '—',
      delta: c.quantity_delta,
      before,
      after,
      source: c.source,
      note: c.notes ?? null,
      actorId: c.created_by ?? null,
      actorName: c.created_by ? (actorNames.get(c.created_by) ?? null) : null,
      roomId: itemId ? (itemMeta.get(itemId)?.roomId ?? null) : null,
      cameraEventId: c.camera_event_id ?? null,
      inferenceResultId: c.inference_result_id ?? null,
      undoOfChangeId: c.undo_of_change_id ?? null,
      undoneByChangeId: undoneBy.get(c.id) ?? null,
    });
  }

  for (const event of args.cameraEvents ?? []) {
    rows.push({
      kind: 'camera_info',
      id: event.id,
      createdAt: event.captured_at,
      name: 'Items rearranged',
      detail: event.detail,
      source: 'camera',
      roomId: event.room_id,
      actorId: null,
      actorName: null,
      thumbnailUrl: event.thumbnail_url ?? null,
      thumbnailPath: event.thumbnail_path ?? null,
    });
  }

  // Transfer rows are emitted at their first linked change's position; a final sort
  // by createdAt DESC keeps the merged list correctly ordered.
  return rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** Adjacent same-item, same-source changes within this span collapse into one
 *  row, so a burst of count clicks reads as a single "N×" entry. */
const GROUP_WINDOW_MS = 5 * 60_000;

/**
 * Collapse runs of adjacent changes for the SAME item and SAME source whose
 * timestamps fall within `windowMs` of the run's newest edge. Five "+1 manual"
 * clicks in a row become one row: net delta, before→after across the whole run,
 * and a `count` of 5. Transfers and item-less rows never merge.
 *
 * Input MUST be newest-first (as buildChangeRows returns) so each run's newest
 * row anchors the window and keeps the surviving createdAt/after correct.
 */
export function groupChangeRows(
  rows: ChangeRow[],
  windowMs: number = GROUP_WINDOW_MS,
): ChangeRow[] {
  const out: ChangeRow[] = [];
  for (const row of rows) {
    const prev = out[out.length - 1];
    if (
      row.kind === 'change' &&
      row.itemId &&
      prev?.kind === 'change' &&
      prev.itemId === row.itemId &&
      prev.source === row.source &&
      prev.actorId === row.actorId &&
      // A correction or a reversed row never merges: each carries a one-to-one
      // linkage to the change it undid (or was undone by), and folding it into
      // a burst would hide that linkage (PM-451).
      row.source !== 'correction' &&
      !row.undoneByChangeId &&
      !prev.undoneByChangeId &&
      new Date(prev.createdAt).getTime() - new Date(row.createdAt).getTime() <= windowMs
    ) {
      // `row` is the older edge of the run: keep prev's newest createdAt/after,
      // sum the deltas, and derive `before` from after − net so the displayed
      // balance stays self-consistent even if a filter trimmed part of the run.
      // For an untrimmed contiguous run this equals the oldest row's `before`.
      const delta = prev.delta + row.delta;
      out[out.length - 1] = {
        ...prev,
        delta,
        before: prev.after - delta,
        count: (prev.count ?? 1) + 1,
        rawChangeIds: [...(prev.rawChangeIds ?? [prev.id]), row.id],
      };
    } else {
      out.push(row);
    }
  }
  return out;
}

export interface ChangeFilter {
  source?: string;
  /**
   * 'in' | 'out' | 'transfer' | 'all'. Transfers are their own Change category
   * (a net-zero move) rather than a Source — shown under 'all' or 'transfer'.
   */
  action?: string;
  itemQuery?: string;
  /** Room filter: a change matches its item's room; a transfer matches from OR to. */
  roomId?: string;
  /** Epoch ms cutoff; rows older than this are dropped. */
  cutoff?: number | null;
  /** Filter to a single actor (user id). Matches change and transfer rows. */
  actorId?: string;
}

export function filterChangeRows(rows: ChangeRow[], f: ChangeFilter): ChangeRow[] {
  const q = f.itemQuery?.trim().toLowerCase() ?? '';
  return rows.filter((r) => {
    if (f.cutoff && new Date(r.createdAt).getTime() < f.cutoff) return false;
    if (f.actorId && r.actorId !== f.actorId) return false;
    if (q && r.kind !== 'camera_info' && !r.name.toLowerCase().includes(q)) return false;

    if (r.kind === 'camera_info') {
      if (q && !`${r.name} ${r.detail}`.toLowerCase().includes(q)) return false;
      if (f.actorId) return false;
      if (f.action && f.action !== 'all') return false;
      if (f.source && f.source !== 'camera') return false;
      if (f.roomId && r.roomId !== f.roomId) return false;
      return true;
    }

    if (r.kind === 'transfer') {
      // Transfers are a Change category now ('transfer'), not a Source: shown
      // only under the Change filter's 'all' or 'transfer', and hidden whenever
      // a Source is chosen (source is an attribute of stock changes, not moves).
      if (f.action && f.action !== 'all' && f.action !== 'transfer') return false;
      if (f.source) return false;
      if (f.roomId && r.fromRoomId !== f.roomId && r.toRoomId !== f.roomId) return false;
      return true;
    }

    // Stock change row — never matches the Transfer change filter.
    if (f.action === 'transfer') return false;
    if (f.source && r.source !== f.source) return false;
    if (f.action === 'in' && r.delta <= 0) return false;
    if (f.action === 'out' && r.delta >= 0) return false;
    if (f.roomId && r.roomId !== f.roomId) return false;
    return true;
  });
}
