// Location READS — never served from cache (mirrors inventory reads).
import type { SupabaseClient } from '@supabase/supabase-js';
import { isReservedRoomName } from './reserved';
// A camera only counts as live while its helper has decoded a recent frame —
// the configured status alone stays 'active' for days after the helper PC goes
// offline. `lib/cameras/liveness` is a leaf module (no camera-surface imports),
// so this read layer shares the one window instead of mirroring it.
import { hasUsableCameraVideo } from '@/lib/cameras/liveness';
import { monitoringResumedAt } from '@/lib/cameras/device-info';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';

interface Sb {
  from: SupabaseClient['from'];
}

const LOCATION_READ_BATCH_SIZE = 500;

export interface LocationRow {
  id: string;
  name: string;
  /** The building (the "Location" tier) this room lives in (rooms.location_id). */
  buildingId: string | null;
  /** Admin-chosen order within the building (rooms.sort_order). */
  sortOrder: number;
  cameraIds: string[];
  /**
   * True when an active camera has a recent decoded frame with no later capture failure.
   */
  cameraLive: boolean;
  /**
   * Latest decoded frame across assigned cameras, if any has checked in. A
   * retired browser camera (see `listLocations`) is left out.
   */
  cameraLastSeenAt: string | null;
  /**
   * The room holds a retired browser camera. It is left out of the two fields above
   * (no "Offline · 3d ago"), but the room still has it — the camera hub lists it as
   * Retired — so the room must not read "No camera" either. Absent reads as false.
   */
  cameraRetired?: boolean;
}

interface RawLocation {
  id: string;
  name: string;
  location_id: string | null;
  sort_order: number;
  cameras:
    | {
        id: string;
        status: string;
        connection_type: string;
        last_seen_at: string | null;
        last_capture_failure_at?: string | null;
        device_info?: unknown;
      }[]
    | null;
}

/**
 * All locations for a facility, ordered with the catch-all "Unassigned" last so
 * the real rooms lead in filter bars and card grids. Camera liveness is folded
 * in from assigned cameras (live = any active camera with usable video).
 */
export async function listLocations(sb: Sb, organizationId: string): Promise<LocationRow[]> {
  // The room tier (renamed from the old `locations` table in 0076). Each room
  // can have multiple cameras; the building it lives in is `location_id`.
  const rawRows: RawLocation[] = [];
  let cursor: string | null = null;
  for (;;) {
    let query = sb
      .from('rooms')
      .select(
        'id, name, location_id, sort_order, cameras!cameras_room_same_organization_fkey(id,status,connection_type,last_seen_at,last_capture_failure_at,device_info)',
      )
      .eq('organization_id', organizationId)
      .order('id', { ascending: true })
      .limit(LOCATION_READ_BATCH_SIZE);
    if (cursor) query = query.gt('id', cursor);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as RawLocation[];
    rawRows.push(...page);
    if (page.length < LOCATION_READ_BATCH_SIZE) break;
    cursor = nextCursor(page, cursor);
  }

  const rows = rawRows.map((l) => {
    const cameras = l.cameras ?? [];
    const isLive = (camera: (typeof cameras)[number]) =>
      camera.status === 'active' &&
      hasUsableCameraVideo(
        camera.last_seen_at,
        camera.connection_type === 'rtsp' ? camera.last_capture_failure_at : null,
        undefined,
        camera.connection_type === 'rtsp' ? monitoringResumedAt(camera.device_info) : undefined,
      );
    // Browser capture was retired, so a webcam or phone camera that is not live
    // never will be again — the camera hub calls it Retired. Its stale heartbeat
    // must not make the room read "Offline · 3d ago" (or hide its setup link).
    const isRetired = (camera: (typeof cameras)[number]) =>
      isBrowserCameraConnectionType(camera.connection_type) && !isLive(camera);
    const watchable = cameras.filter((camera) => !isRetired(camera));
    return {
      id: l.id,
      name: l.name,
      buildingId: l.location_id,
      sortOrder: l.sort_order,
      cameraIds: cameras.map((camera) => camera.id),
      cameraLive: watchable.some(isLive),
      cameraLastSeenAt:
        watchable
          .map((camera) => camera.last_seen_at)
          .filter((seen): seen is string => seen !== null)
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null,
      cameraRetired: cameras.some(isRetired),
    };
  });

  // Honour the admin's sort_order, then name; reserved system rooms (Unassigned /
  // Receiving) are always parked last.
  rows.sort((a, b) => {
    const au = isReservedRoomName(a.name) ? 1 : 0;
    const bu = isReservedRoomName(b.name) ? 1 : 0;
    if (au !== bu) return au - bu;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.name.localeCompare(b.name);
  });
  return rows;
}

function nextCursor(rows: readonly { id: string }[], previous: string | null): string {
  const next = rows.at(-1)?.id;
  if (!next || next === previous) {
    throw new Error('Location read pagination did not advance');
  }
  return next;
}
