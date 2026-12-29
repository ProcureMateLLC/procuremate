/**
 * "Count may be off" for an item (PM-621): one plain flag per item, kept apart
 * from camera review and from any concealment wording. Pure: the reads are
 * `stock-discrepancies-load.ts`.
 *
 * Decided by Claude on 2026-10-22 (plan
 * DECISIONS.md, PM-621 row). A discrepancy is one of exactly three things (the
 * third since 20261023193000):
 *
 * 1. `recount_differed`: a person's count found a different number than the
 *    records held (a `commit_scan_count` receipt line, whose `previous_quantity`
 *    is the reviewed baseline plus every recorded change). The phone's shelf
 *    count, the camera starting-stock review and a count from a camera card all
 *    write one. It is already corrected: the count replaced the number. It reads
 *    "Recount found 2 fewer than recorded" until a newer count: a later count of
 *    the item (a newer `scan_commits` row that counted it, `countedItemOf`), or
 *    a later manual, unknown or correction change of the item.
 * 2. `count_may_be_off`: a camera reading still waiting for a person saw more of
 *    the item taken than the records hold, so confirming it would take the count
 *    below zero (the database refuses that approval, `REMOVAL_EXCEEDS_STOCK`).
 *    It clears when the reading closes (it is no longer waiting) or a person's
 *    later count of the item arrives: a manual, unknown or correction change
 *    with no camera reading behind it (`stock_order_hold`'s baseline rule; a
 *    delivery, move, usage or the like adds or removes stock without counting
 *    it, `commutesWithReading`).
 * 3. `camera_drift`: under autonomous mode with drift writes switched on for the
 *    workspace, the camera applied a take although the number it saw on the shelf
 *    before the take differed from the record, or it saw none (the receipt's
 *    acceptance `autonomous_drift`). The change itself was applied to the record,
 *    so the record may still be off by that difference. It shows while that
 *    write is the item's newest automatic camera write, until a person's later
 *    count of the item: Count now on the item (`POST /api/inventory/[id]/count`),
 *    which clears it even when it confirms the record, or a count of its room. A
 *    later automatic write whose seen count matched the record (acceptance
 *    `autonomous`) clears it too.
 *
 * A camera shelf count that merely differs from the record is otherwise NOT a
 * discrepancy: the camera counts only the watched shelf (20261018190000), and on
 * a stacked shelf only the front row, so that difference is normal and would
 * raise a flag that keeps coming back. Only a drift write, which changed the
 * count anyway, is flagged. Nor is a reading the gate held back for another reason
 * (`unit_mismatch`, `duplicate_active_row`): its package count is not in the
 * item's unit, so it says nothing about the item's count.
 *
 * Nothing here is stored, dismissed or notified, and it never changes the
 * reorder engine's buy/move/ok verdict: it sits beside it.
 */

import { commutesWithReading } from '@/lib/review/since-reading';

/** A waiting camera reading's stored proposal, as the loader reads it. */
export interface WaitingReadingRow {
  id: string;
  captured_at: string | null;
  created_at: string;
  /** `summary.catalog_selection`, the model's room-list answer, or null. */
  catalog_selection: unknown;
  /** `summary.catalog_suggestion`, the gate's stamp on that answer, or null. */
  catalog_suggestion: unknown;
  pending_deltas: unknown;
}

/** One live room item, as the loader reads it. */
export interface DiscrepancyItemRow {
  id: string;
  room_id: string | null;
  quantity_on_hand: number;
}

/** One `inventory_changes` row after a reading or a recount. */
export interface DiscrepancyChangeRow {
  inventory_item_id: string;
  created_at: string;
  source: string | null;
  transfer_id: string | null;
  inference_result_id: string | null;
  /** An Undo reverses one change; it is never a count (20261023060000). */
  undo_of_change_id?: string | null;
}

/**
 * One recent automatic camera write (an approved reading whose receipt says
 * `autonomous` or `autonomous_drift`), as the loader reads it.
 */
export interface AutomaticWriteRow {
  id: string;
  created_at: string;
  /** `summary.receipt`: the item, the acceptance and, for drift, what the camera saw. */
  receipt: unknown;
}

/** One `scan_commits` row: which room was counted, when, and its receipt. */
export interface ScanCommitRow {
  room_id: string;
  created_at: string;
  receipt: unknown;
}

export type StockDiscrepancy =
  | {
      kind: 'count_may_be_off';
      itemId: string;
      /** The waiting reading to answer: the earliest one when several are waiting. */
      resultId: string;
      /** How many the camera saw taken. */
      taken: number;
      /** What the records hold now. */
      recorded: number;
      seenAt: string;
    }
  | {
      kind: 'camera_drift';
      itemId: string;
      /** What the camera saw on the shelf before its change, or null when it saw none. */
      seenBefore: number | null;
      /** What the records held when the camera changed them. */
      recorded: number;
      changedAt: string;
    }
  | {
      kind: 'recount_differed';
      itemId: string;
      previous: number;
      counted: number;
      countedAt: string;
    };

export interface StockDiscrepancyInput {
  readings: readonly WaitingReadingRow[];
  items: readonly DiscrepancyItemRow[];
  changes: readonly DiscrepancyChangeRow[];
  commits: readonly ScanCommitRow[];
  /** Recent automatic camera writes, any order. */
  automaticWrites?: readonly AutomaticWriteRow[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function itemIdOf(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

function wholeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** When the camera saw a reading: the earlier of capture and receipt, as the database takes it. */
function seenAtOf(reading: WaitingReadingRow): string {
  if (!reading.captured_at) return reading.created_at;
  return Date.parse(reading.captured_at) <= Date.parse(reading.created_at)
    ? reading.captured_at
    : reading.created_at;
}

/**
 * What one waiting reading would take from each item it is tied to, summed per
 * item as the approval sums it: every stored change naming an item (resolved or
 * suggested). For a change naming none, the model's matched room-list choice
 * counts only when the gate held it back as `out_of_range`, which is this very
 * case; a choice held back for its unit or a duplicate row is in another unit
 * than the item's count. Additions take nothing.
 */
export function readingRemovals(reading: WaitingReadingRow): Map<string, number> {
  const choice =
    isRecord(reading.catalog_selection) &&
    reading.catalog_selection.status === 'matched' &&
    isRecord(reading.catalog_suggestion) &&
    reading.catalog_suggestion.reason === 'out_of_range'
      ? itemIdOf(reading.catalog_selection.inventory_item_id)
      : null;
  const removals = new Map<string, number>();
  const deltas = Array.isArray(reading.pending_deltas) ? reading.pending_deltas : [];
  for (const delta of deltas) {
    if (!isRecord(delta)) continue;
    const quantity = wholeCount(delta.quantity);
    if (quantity === null || quantity >= 0) continue;
    const item =
      itemIdOf(delta.inventory_item_id) ?? itemIdOf(delta.suggested_inventory_item_id) ?? choice;
    if (!item) continue;
    removals.set(item, (removals.get(item) ?? 0) - quantity);
  }
  return removals;
}

/**
 * Legacy receipt coverage: one named item, or null for a room count. New receipts
 * explicitly name every counted item, including unchanged lines. For older
 * receipts, a count of one item names it in its request
 * id: Count now on the item (`item-count:<item>:…`, `lib/inventory/item-count.ts`)
 * and a count from a camera card (`camera-review:<result>:<item>:…`,
 * `lib/review/count-from-review.ts`). Neither counts the item's neighbours.
 */
export function countedItemOf(commit: ScanCommitRow): string | null {
  const requestId = isRecord(commit.receipt) ? commit.receipt.request_id : null;
  if (typeof requestId !== 'string') return null;
  const parts = requestId.split(':');
  if (parts[0] === 'item-count') return itemIdOf(parts[1]);
  if (parts[0] === 'camera-review') return itemIdOf(parts[2]);
  return null;
}

/** A person's count or correction of the item: a change that may be a count. */
function isCount(change: DiscrepancyChangeRow): boolean {
  return change.inference_result_id === null && !commutesWithReading(change);
}

/** The receipt's changed lines: `applied` entries with an item and both quantities. */
export function recountLines(
  commit: ScanCommitRow,
): { itemId: string; previous: number; counted: number }[] {
  const applied = isRecord(commit.receipt) ? commit.receipt.applied : null;
  if (!Array.isArray(applied)) return [];
  const lines: { itemId: string; previous: number; counted: number }[] = [];
  for (const line of applied) {
    if (!isRecord(line)) continue;
    const itemId = itemIdOf(line.inventory_item_id);
    const previous = wholeCount(line.previous_quantity);
    const counted = wholeCount(line.counted_quantity);
    if (itemId && previous !== null && counted !== null && previous !== counted) {
      lines.push({ itemId, previous, counted });
    }
  }
  return lines;
}

/** Each item's newest recount line, with the commit it came from. */
function newestRecounts(commits: readonly ScanCommitRow[]) {
  const newest = new Map<
    string,
    { previous: number; counted: number; countedAt: string; roomId: string }
  >();
  const sorted = [...commits].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  for (const commit of sorted) {
    for (const line of recountLines(commit)) {
      if (newest.has(line.itemId)) continue;
      newest.set(line.itemId, { ...line, countedAt: commit.created_at, roomId: commit.room_id });
    }
  }
  return newest;
}

/**
 * Each item's newest automatic camera write, kept only when it was a drift write
 * (acceptance `autonomous_drift`) with a readable record count. A later write
 * whose seen count matched the record replaces it, and so clears the flag.
 */
export function newestDrifts(
  writes: readonly AutomaticWriteRow[],
): Map<string, { seenBefore: number | null; recorded: number; changedAt: string }> {
  const newest = new Map<string, { receipt: Record<string, unknown>; at: string }>();
  for (const write of writes) {
    if (!isRecord(write.receipt)) continue;
    const item = itemIdOf(write.receipt.inventory_item_id);
    if (!item) continue;
    const current = newest.get(item);
    if (current && Date.parse(current.at) >= Date.parse(write.created_at)) continue;
    newest.set(item, { receipt: write.receipt, at: write.created_at });
  }
  const drifts = new Map<
    string,
    { seenBefore: number | null; recorded: number; changedAt: string }
  >();
  for (const [item, { receipt, at }] of newest) {
    if (receipt.acceptance !== 'autonomous_drift' || !isRecord(receipt.drift)) continue;
    const recorded = wholeCount(receipt.drift.recorded);
    if (recorded === null) continue;
    drifts.set(item, {
      seenBefore: wholeCount(receipt.drift.seen_before),
      recorded,
      changedAt: at,
    });
  }
  return drifts;
}

/**
 * From when each item's possible flag could be cleared by a person's count: the
 * earliest waiting reading of it, its newest drift write, or its newest recount.
 * The loader reads only the changes after these times.
 */
export function discrepancyWindows(
  input: Pick<StockDiscrepancyInput, 'readings' | 'commits' | 'automaticWrites'>,
): Map<string, string> {
  const windows = new Map<string, string>();
  const keep = (item: string, at: string) => {
    const current = windows.get(item);
    if (current === undefined || Date.parse(at) < Date.parse(current)) windows.set(item, at);
  };
  for (const reading of input.readings) {
    const seenAt = seenAtOf(reading);
    for (const item of readingRemovals(reading).keys()) keep(item, seenAt);
  }
  for (const [item, drift] of newestDrifts(input.automaticWrites ?? []))
    keep(item, drift.changedAt);
  for (const [item, recount] of newestRecounts(input.commits)) keep(item, recount.countedAt);
  return windows;
}

/**
 * One flag per live item, keyed by lowercase item id. A reading that still
 * needs a person outranks a recount that already corrected the number.
 */
export function buildStockDiscrepancies(
  input: StockDiscrepancyInput,
): Map<string, StockDiscrepancy> {
  const items = new Map(input.items.map((item) => [item.id.toLowerCase(), item]));
  const countsByItem = new Map<string, number[]>();
  for (const change of input.changes) {
    if (!isCount(change)) continue;
    const item = change.inventory_item_id.toLowerCase();
    const list = countsByItem.get(item) ?? [];
    list.push(Date.parse(change.created_at));
    countsByItem.set(item, list);
  }
  const countedAfter = (item: string, at: string) =>
    (countsByItem.get(item) ?? []).some((time) => time > Date.parse(at));
  // A later stored count that covered the item: a count of it, or of its room.
  const commitCountedAfter = (item: string, roomId: string | null, at: string) =>
    input.commits.some((commit) => {
      if (Date.parse(commit.created_at) <= Date.parse(at)) return false;
      // New receipts retain all counted identities, even when no line changed.
      // A partial shelf scan therefore never clears a neighbour's warning.
      if (isRecord(commit.receipt) && Array.isArray(commit.receipt.counted_inventory_item_ids)) {
        return commit.receipt.counted_inventory_item_ids.some((id) => itemIdOf(id) === item);
      }
      const counted = countedItemOf(commit);
      return counted === null ? roomId !== null && commit.room_id === roomId : counted === item;
    });

  const flags = new Map<string, StockDiscrepancy>();

  // 2. Waiting readings that take more than the records hold, earliest first.
  const readings = [...input.readings].sort(
    (a, b) => Date.parse(seenAtOf(a)) - Date.parse(seenAtOf(b)) || a.id.localeCompare(b.id),
  );
  for (const reading of readings) {
    const seenAt = seenAtOf(reading);
    for (const [item, taken] of readingRemovals(reading)) {
      const recorded = items.get(item)?.quantity_on_hand;
      if (recorded === undefined || flags.has(item)) continue;
      if (taken <= recorded || countedAfter(item, seenAt)) continue;
      flags.set(item, {
        kind: 'count_may_be_off',
        itemId: item,
        resultId: reading.id,
        taken,
        recorded,
        seenAt,
      });
    }
  }

  // 3. The newest drift write of each item, until a later count of it or its room.
  for (const [item, drift] of newestDrifts(input.automaticWrites ?? [])) {
    const row = items.get(item);
    if (flags.has(item) || !row) continue;
    if (countedAfter(item, drift.changedAt)) continue;
    if (commitCountedAfter(item, row.room_id, drift.changedAt)) continue;
    flags.set(item, { kind: 'camera_drift', itemId: item, ...drift });
  }

  // 1. The newest recount line of each item, until a newer count of it or its room.
  for (const [item, recount] of newestRecounts(input.commits)) {
    const row = items.get(item);
    if (flags.has(item) || !row) continue;
    // Its own change shares the commit's transaction time; only a later one counts.
    if (countedAfter(item, recount.countedAt)) continue;
    if (commitCountedAfter(item, row.room_id, recount.countedAt)) continue;
    flags.set(item, {
      kind: 'recount_differed',
      itemId: item,
      previous: recount.previous,
      counted: recount.counted,
      countedAt: recount.countedAt,
    });
  }
  return flags;
}

/** What a person reads: the pill's words, its tone, and the sentence beside it. */
export interface StockDiscrepancyView {
  kind: StockDiscrepancy['kind'];
  itemId: string;
  /** `warn` for a reading that needs a person; `quiet` for a count already corrected. */
  tone: 'warn' | 'quiet';
  label: string;
  sentence: string;
  /**
   * The waiting reading Count now closes (count_may_be_off only). A warn flag
   * without one (camera_drift) is answered by counting the item itself.
   */
  resultId: string | null;
}

export function describeStockDiscrepancy(discrepancy: StockDiscrepancy): StockDiscrepancyView {
  if (discrepancy.kind === 'count_may_be_off') {
    return {
      kind: discrepancy.kind,
      itemId: discrepancy.itemId,
      tone: 'warn',
      label: 'Count may be off',
      sentence: `Count may be off: the camera saw ${discrepancy.taken} taken, but the records hold ${discrepancy.recorded}. Count it now.`,
      resultId: discrepancy.resultId,
    };
  }
  if (discrepancy.kind === 'camera_drift') {
    const saw =
      discrepancy.seenBefore === null
        ? 'couldn’t see how many were on the shelf when it changed the count'
        : `saw ${discrepancy.seenBefore} on the shelf when it changed the count`;
    return {
      kind: discrepancy.kind,
      itemId: discrepancy.itemId,
      tone: 'warn',
      label: 'Count may be off',
      sentence: `Count may be off: the camera ${saw}, and the records held ${discrepancy.recorded}. Count it to be sure.`,
      resultId: null,
    };
  }
  const difference = discrepancy.counted - discrepancy.previous;
  const words = `${Math.abs(difference)} ${difference < 0 ? 'fewer' : 'more'} than recorded`;
  return {
    kind: discrepancy.kind,
    itemId: discrepancy.itemId,
    tone: 'quiet',
    label: `Recount: ${words}`,
    sentence: `Recount found ${words}. The count was corrected to ${discrepancy.counted}.`,
    resultId: null,
  };
}

/** What a page shows for one item row: its flag in words, or null. */
export function stockDiscrepancyViewFor(
  flags: ReadonlyMap<string, StockDiscrepancy>,
  itemId: string,
): StockDiscrepancyView | null {
  const found = flags.get(itemId.toLowerCase());
  return found ? describeStockDiscrepancy(found) : null;
}

/** One flag for a row that sums several rooms' rows: a waiting reading first. */
export function combineStockDiscrepancies(
  views: readonly (StockDiscrepancyView | null | undefined)[],
): StockDiscrepancyView | null {
  const present = views.filter((view): view is StockDiscrepancyView => Boolean(view));
  return present.find((view) => view.tone === 'warn') ?? present[0] ?? null;
}
