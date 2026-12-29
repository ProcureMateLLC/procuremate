/**
 * Accountability reads for the Locations surfaces — "who touched this room last"
 * and a room's recent activity feed. Both read the existing `inventory_changes`
 * ledger (joining the acting user) with no schema changes.
 *
 * A failed read is reported to the caller (`failedRoomIds` / `ok: false`) and
 * logged at error, so the UI can show a distinct "unavailable" state rather than
 * a misleading "no activity yet" — a false "nobody touched this" is worse than a
 * visible gap on an accountability surface.
 *
 * Kept apart from the pure rollups (aggregate.ts) so those stay Supabase-free.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { actorName, one, type Embed, type UserEmbed } from '@/lib/supabase/embed';
import { automaticChangeOf, isAutomaticCameraChange } from '@/lib/cameras/autonomous-mode';
import { loadAutomaticCameraNames } from '@/lib/cameras/automatic-change-load';
import type { AutomaticChange } from '@/lib/inventory/timeline';

interface Sb {
  from: SupabaseClient['from'];
}

export interface LastActivity {
  actorName: string | null;
  at: string; // ISO timestamp
}

/** Last-activity lookup plus the rooms whose read failed (vs genuinely empty). */
export interface LastActivityByRoom {
  byRoom: Map<string, LastActivity>;
  failedRoomIds: Set<string>;
}

interface LastActivityRow {
  created_at: string;
  actor: Embed<UserEmbed>;
}

/**
 * Most-recent stock change for each given room, keyed by room id. Runs one
 * indexed `limit(1)` read per room in parallel so a room's true latest change is
 * always found — a single windowed org-wide scan would silently miss a quiet
 * room whose newest change is older than the window (a false "no activity yet"
 * on an accountability surface). Room count is bounded by the rooms on screen.
 */
export async function loadLastActivityByRoom(
  sb: Sb,
  organizationId: string,
  roomIds: string[],
): Promise<LastActivityByRoom> {
  const byRoom = new Map<string, LastActivity>();
  const failedRoomIds = new Set<string>();
  let firstError: string | null = null;

  await Promise.all(
    roomIds.map(async (roomId) => {
      try {
        const { data, error } = await sb
          .from('inventory_changes')
          .select('created_at, actor:users(name, email), inventory_items!inner(room_id)')
          .eq('organization_id', organizationId)
          .eq('inventory_items.room_id', roomId)
          .order('created_at', { ascending: false })
          .limit(1);
        if (error) throw new Error(error.message);
        const first = ((data ?? []) as unknown as LastActivityRow[])[0];
        if (first) {
          byRoom.set(roomId, { actorName: actorName(first.actor), at: first.created_at });
        }
      } catch (err) {
        failedRoomIds.add(roomId);
        firstError ??= err instanceof Error ? err.message : String(err);
      }
    }),
  );

  if (failedRoomIds.size > 0) {
    logger.error('loadLastActivityByRoom: some room reads failed', {
      organizationId,
      failedRooms: failedRoomIds.size,
      error: firstError,
    });
  }
  return { byRoom, failedRoomIds };
}

export interface RoomActivityEntry {
  id: string;
  at: string; // ISO
  delta: number; // signed change
  source: string | null;
  actorName: string | null;
  itemName: string | null;
  note: string | null;
  /** Set only on a camera change no person approved (PM-497). */
  automatic?: AutomaticChange;
}

/** A room's feed plus whether the read succeeded — empty is not the same as failed. */
export interface RoomActivityResult {
  ok: boolean;
  entries: RoomActivityEntry[];
}

interface RoomActivityRow {
  id: string;
  quantity_delta: number;
  source: string | null;
  created_at: string;
  notes: string | null;
  created_by: string | null;
  inference_result_id: string | null;
  actor: Embed<UserEmbed>;
  inventory_items: Embed<{ display_name: string | null }>;
}

/**
 * A single room's recent activity feed (newest first). Scoped to the room's own
 * item ids so the query stays a plain `in (...)` with no embed filter. `ok` is
 * false only when the read fails, letting the UI tell an empty room from a failed
 * load instead of showing "no activity yet" for both. The try guards only the
 * awaited query, so a bug in the row shaping surfaces instead of masquerading as
 * an empty feed.
 */
export async function loadRoomActivity(
  sb: Sb,
  organizationId: string,
  itemIds: string[],
  limit = 12,
): Promise<RoomActivityResult> {
  if (itemIds.length === 0) return { ok: true, entries: [] };

  let rows: RoomActivityRow[];
  try {
    const { data, error } = await sb
      .from('inventory_changes')
      .select(
        'id, quantity_delta, source, created_at, notes, created_by, inference_result_id, actor:users(name, email), inventory_items!inner(display_name)',
      )
      .eq('organization_id', organizationId)
      .in('inventory_item_id', itemIds)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    rows = data ?? [];
  } catch (err) {
    logger.error('loadRoomActivity failed', {
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, entries: [] };
  }

  const attribution = (r: RoomActivityRow) => ({
    source: r.source,
    actorId: r.created_by,
    inferenceResultId: r.inference_result_id,
  });
  const cameraNames = await loadAutomaticCameraNames(
    sb,
    organizationId,
    rows.flatMap((r) =>
      isAutomaticCameraChange(attribution(r)) && r.inference_result_id
        ? [r.inference_result_id]
        : [],
    ),
  );
  return {
    ok: true,
    entries: rows.map((r) => {
      const automatic = automaticChangeOf(attribution(r), cameraNames);
      return {
        id: r.id,
        at: r.created_at,
        delta: r.quantity_delta,
        source: r.source,
        actorName: actorName(r.actor),
        itemName: one(r.inventory_items)?.display_name ?? null,
        note: r.notes,
        ...(automatic ? { automatic } : {}),
      };
    }),
  };
}
