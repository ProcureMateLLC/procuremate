/**
 * Readings the camera gate held only because an earlier reading of the same item
 * was still waiting (PM-497 A2). Once that one is answered,
 * `release_held_camera_readings` re-runs the unchanged gate on them, oldest first.
 * Pure: which items a reading is tied to, and which (workspace, item) pairs a
 * sweep should release.
 */

/**
 * The one review reason the database releases, kept in step with
 * 20261023060000. Stock holds (a before count that does not match, a later count,
 * an unseen count) are never released: a delivery, a use or an Undo can make the
 * numbers equal by chance, and a duplicate reading would then apply twice.
 */
export const HELD_REVIEW_REASONS = ['earlier_movement_unresolved'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function idOf(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

/**
 * The room items a reading is tied to, as the database's order rule reads them:
 * the camera's matched room-list choice, the gate's suggestion, and any item a
 * delta names (pending, or written by an approval).
 */
export function itemsTiedToReading(reading: {
  summary: unknown;
  pending_deltas?: unknown;
  deltas?: unknown;
}): string[] {
  const ids = new Set<string>();
  const summary = record(reading.summary);
  const selection = record(summary?.catalog_selection);
  if (selection?.status === 'matched') {
    const id = idOf(selection.inventory_item_id);
    if (id) ids.add(id);
  }
  const suggestion = idOf(record(summary?.catalog_suggestion)?.suggested_inventory_item_id);
  if (suggestion) ids.add(suggestion);
  for (const list of [reading.pending_deltas, reading.deltas]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const delta = record(entry);
      for (const key of ['inventory_item_id', 'suggested_inventory_item_id']) {
        const id = idOf(delta?.[key]);
        if (id) ids.add(id);
      }
    }
  }
  return [...ids];
}

export interface HeldReleasePair {
  organizationId: string;
  itemId: string;
}

/** One release per (workspace, item), in the order the rows were read (oldest first). */
export function heldReleasePairs(
  rows: readonly { organization_id: string; summary: unknown; pending_deltas?: unknown }[],
): HeldReleasePair[] {
  const seen = new Set<string>();
  const pairs: HeldReleasePair[] = [];
  for (const row of rows) {
    for (const itemId of itemsTiedToReading(row)) {
      const key = `${row.organization_id}:${itemId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ organizationId: row.organization_id, itemId });
    }
  }
  return pairs;
}
