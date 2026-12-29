import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { MONITORING_AREA_LABEL, monitoringConfigRevision } from '@/lib/cameras/monitoring-area';
import { countsAsRoomView } from '@/lib/cameras/room-camera-guard';
import { boundingBoxSchema } from '@/lib/validation/schemas';

type ServiceClient = SupabaseClient<Database>;

export type CaptureContext =
  | {
      ok: true;
      room: { id: string };
      monitoringBox: { x: number; y: number; width: number; height: number };
      /**
       * Network cameras assigned to the room, this one included. Above one, the
       * review gate parks every reading there as `multiple_camera_coverage`.
       */
      networkCameraCount: number;
    }
  | {
      ok: false;
      status: 422 | 409;
      code: 'room_unknown' | 'monitoring_config_changed';
      message: string;
    }
  | { ok: false; status: 500; error: unknown };

/**
 * Prove the helper's capture context still describes this camera.
 *
 * A camera fact (a result, or a clip sent for identification) is valid only for
 * the exact room + admin-selected rectangle that produced it. The room must be
 * real, belong to this org, and still own the camera; the config revision must
 * still be the one the cloud is publishing. Anything else is stale input and is
 * rejected before a row, a gate call or a model call can exist. Shared by
 * `/api/agent/results` and `/api/agent/recognize` so the two can never disagree.
 */
export async function loadCaptureContext(
  sb: ServiceClient,
  args: { organizationId: string; cameraId: string; roomId: string; configRevision: string },
): Promise<CaptureContext> {
  const { data: room, error: roomError } = await sb
    .from('rooms')
    .select(
      'id, cameras!cameras_room_same_organization_fkey(id, connection_type), camera_stock_state(capture_epoch)',
    )
    .eq('organization_id', args.organizationId)
    .eq('id', args.roomId)
    .maybeSingle();
  if (roomError) return { ok: false, status: 500, error: roomError };
  if (!room) {
    return {
      ok: false,
      status: 422,
      code: 'room_unknown',
      message: 'The capture room does not exist in this workspace',
    };
  }
  if (!room.cameras.some((camera) => camera.id === args.cameraId)) {
    return {
      ok: false,
      status: 409,
      code: 'monitoring_config_changed',
      message: 'The camera monitoring configuration changed after this event was captured',
    };
  }
  const { data: zone, error: zoneError } = await sb
    .from('zones')
    .select('bounding_box, created_at')
    .eq('organization_id', args.organizationId)
    .eq('camera_id', args.cameraId)
    .eq('label', MONITORING_AREA_LABEL)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (zoneError) return { ok: false, status: 500, error: zoneError };
  const monitoringBox = boundingBoxSchema.safeParse(zone?.bounding_box);
  if (
    !monitoringBox.success ||
    args.configRevision !==
      monitoringConfigRevision(room.id, monitoringBox.data, room.camera_stock_state?.capture_epoch)
  ) {
    return {
      ok: false,
      status: 409,
      code: 'monitoring_config_changed',
      message: 'The camera monitoring configuration changed after this event was captured',
    };
  }
  return {
    ok: true,
    room: { id: room.id },
    monitoringBox: monitoringBox.data,
    networkCameraCount: room.cameras.filter((camera) => countsAsRoomView(camera.connection_type))
      .length,
  };
}
