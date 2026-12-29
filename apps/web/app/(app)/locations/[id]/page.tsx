import { notFound } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { cameraDisplayName } from '@/lib/cameras/display-name';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { loadLocationItems } from '@/lib/locations/load';
import { loadItemVerdicts } from '@/lib/buy/reorder-board-load';
import { stockDiscrepancyViewFor } from '@/lib/inventory/stock-discrepancies';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';
import { loadRoomActivity } from '@/lib/locations/activity-load';
import { listBuildings } from '@/lib/locations/building-reads';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { categoryKeyFor } from '@/components/inventory/category-icon';
import type { InventoryListRow } from '@/components/inventory/inventory-list';
import { UndoToast } from '@/components/inventory/undo-toast';
import { RoomDetail } from './room-detail';

export const dynamic = 'force-dynamic';

/**
 * A single room, opened from the Locations bubble grid: the room's camera
 * footage up top, then a white inventory table where counts are shown and par
 * levels are edited inline. Rename / move-building / delete live behind the
 * pencil next to the room name. Connecting a camera is the top-right action.
 */
export default async function RoomPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ action?: string; undo?: string; undoName?: string; cascaded?: string }>;
}) {
  const session = await requireSession();
  const supabase = await createClient();
  const { id } = await params;
  const query = await searchParams;
  const canManage = session.role !== 'staff';

  const [{ items, locations }, buildings, verdicts, discrepancies] = await Promise.all([
    loadLocationItems(supabase, session.organizationId),
    listBuildings(supabase, session.organizationId),
    loadItemVerdicts(supabase, session.organizationId),
    loadStockDiscrepancies(supabase, session.organizationId),
  ]);

  const room = locations.find((l) => l.id === id);
  if (!room) notFound();

  // A stale undo URL must not offer to restore a row already restored, or one
  // belonging to another room. The restore endpoint still enforces permissions.
  let undoIds: string[] = [];
  if (typeof query.undo === 'string' && query.undo) {
    const { data: removedRows } = await supabase
      .from('inventory_items')
      .select('id')
      .in('id', query.undo.split(','))
      .eq('organization_id', session.organizationId)
      .eq('room_id', room.id)
      .not('removed_at', 'is', null);
    undoIds = (removedRows ?? []).map((row) => row.id);
  }

  const buildingName = room.buildingId
    ? (buildings.find((b) => b.id === room.buildingId)?.name ?? null)
    : null;
  const isReserved = isReservedRoomName(room.name);

  const inRoom = items.filter((it) => it.locationId === id);

  const roomItems = inRoom.map((it) => ({
    id: it.id,
    name: it.name,
    quantity: it.quantity,
    par: it.par,
    // Raw reorder_point (null/0 = no par set) drives the par-coverage stat; `par`
    // is the display fallback used for editing.
    reorderPoint: it.reorderPoint,
    verdict: verdicts.get(it.id) ?? 'ok',
    discrepancy: stockDiscrepancyViewFor(discrepancies, it.id),
  }));

  // Recent activity for this room (who counted / adjusted / moved what) — the
  // accountability feed in the detail rail. Read-only; a failed read surfaces as
  // "unavailable" rather than an empty feed.
  const activity = await loadRoomActivity(
    supabase,
    session.organizationId,
    inRoom.map((it) => it.id),
  );

  // Enriched rows for the rich InventoryList (default view). Non-aggregate — a
  // room is a single location, so each stock row stands on its own. `par` (with
  // the display fallback) feeds the read-only PAR column.
  const roomListRows: InventoryListRow[] = inRoom.map((it) => ({
    id: it.id,
    name: it.name,
    category: it.category,
    zone: null,
    vendor: null,
    iconKey: categoryKeyFor(it.category, it.name),
    locationId: it.locationId,
    locationName: it.locationName,
    quantity: it.quantity,
    unit: it.unit,
    reorderPoint: it.par,
    daysRemaining: it.daysLeft,
    daysLabel: it.daysLabel,
    usagePerWeek: it.usagePerWeek,
    extendedStatus: it.status,
    verdict: verdicts.get(it.id) ?? 'ok',
    discrepancy: stockDiscrepancyViewFor(discrepancies, it.id),
  }));

  const locationOptions = locations.map((l) => ({ id: l.id, name: l.name }));

  // Every custom category in use across the org (derived from all items, not just
  // this room's), so the room's category picker offers a category coined in
  // another room instead of forcing the user to retype it.
  const categoryOptions = Array.from(
    new Set(items.map((it) => it.category?.trim()).filter((c): c is string => !!c && c.length > 0)),
  ).sort((a, b) => a.localeCompare(b));

  const { data: assignedCameras, error: cameraError } = await supabase
    .from('cameras')
    .select(
      'id, created_at, status, connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
    )
    .eq('room_id', room.id)
    .eq('organization_id', session.organizationId)
    .order('created_at')
    .order('id');
  if (cameraError) throw new Error(cameraError.message);
  const cameraRows = assignedCameras ?? [];
  const cameras = await Promise.all(
    cameraRows.map(async (camera) => {
      let snapshotUrl: string | null = null;
      // On-site cameras never upload snapshots; only browser cameras have them.
      if (isBrowserCameraConnectionType(camera.connection_type)) {
        const { data: event, error } = await supabase
          .from('camera_events')
          .select('snapshot_url')
          .eq('camera_id', camera.id)
          .eq('organization_id', session.organizationId)
          .not('snapshot_url', 'is', null)
          // A pruned picture keeps its row; past retention it would be a broken image.
          .gte('created_at', evidenceRetentionCutoffIso())
          .order('triggered_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw new Error(error.message);
        snapshotUrl = event?.snapshot_url ?? null;
      }
      return {
        id: camera.id,
        label: cameraDisplayName({ name: room.name, cameras: cameraRows }, camera.id),
        connectionType: camera.connection_type,
        // The tile shows a pause even in a plain browser, where no activity feed runs:
        // without it a paused camera missing its clip OK would read as held, and
        // confirming would promise watching while the camera stays paused.
        paused: camera.status === 'paused',
        // Resuming from the tile asks for the clip OK the Cameras list asks for.
        clipConsentNeeded: camera.connection_type === 'rtsp' && !hasCurrentClipConsent(camera),
        snapshotUrl,
      };
    }),
  );

  const buildingOptions = buildings.map((b) => ({ id: b.id, name: b.name }));

  return (
    <>
      <RoomDetail
        organizationId={session.organizationId}
        room={{
          id: room.id,
          name: room.name,
          buildingId: room.buildingId,
          buildingName,
          isReserved,
        }}
        canManage={canManage}
        buildings={buildingOptions}
        items={roomItems}
        listRows={roomListRows}
        locationOptions={locationOptions}
        categoryOptions={categoryOptions}
        cameras={cameras}
        activity={activity.entries}
        activityUnavailable={!activity.ok}
        initialAction={query.action === 'count' ? 'count' : query.action === 'snap' ? 'snap' : null}
      />
      {undoIds.length > 0 ? (
        <UndoToast
          key={undoIds.join(',')}
          itemIds={undoIds}
          itemName={typeof query.undoName === 'string' ? query.undoName : 'item'}
          cascadedRecsCount={Number(query.cascaded ?? 0)}
        />
      ) : null}
    </>
  );
}
