import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, failInternal, ok, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { MONITORING_AREA_LABEL } from '@/lib/cameras/monitoring-area';
import { boundingBoxSchema } from '@/lib/validation/schemas';
import { z } from 'zod';
import { isCameraOwnerOnline } from '@/lib/cameras/owner-availability';
import { cameraDisplayName } from '@/lib/cameras/display-name';
import { isSetupDismissed, deviceInfoText } from '@/lib/cameras/device-info';
import { cameraReconnectSnapshot, canReconnectSavedCamera } from '@/lib/cameras/reassociation';
import { canViewSiblingCamera, type ViewOnlyCamera } from '@/lib/cameras/view-only';
import { createCameraViewAssertion } from '@/lib/camera/bridge-session';
import { getEnv } from '@/lib/env';

/** A room as the setup read selects it: PostgREST may embed its building as one row or a list. */
interface SetupRoomRow {
  id: string;
  name: string;
  locations: { name: string } | { name: string }[] | null;
}

export const dynamic = 'force-dynamic';

const querySchema = z.object({ agent_id: z.string().uuid() });
const SETUP_ROW_LIMIT = 250;
interface SiblingCameraRow extends ViewOnlyCamera {
  ip_address: string | null;
  mac_address: string | null;
  owner: { status: string; last_heartbeat_at: string | null } | null;
}

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an admin can connect cameras.', 403, 'forbidden');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const parsed = querySchema.safeParse({
      agent_id: new URL(request.url).searchParams.get('agent_id'),
    });
    if (!parsed.success)
      return fail('Camera runtime identity is required.', 422, 'invalid_request');

    const supabase = await createClient();
    const { data: ownedAgent, error: agentError } = await supabase
      .from('agents')
      .select('id')
      .eq('id', parsed.data.agent_id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (agentError) return failInternal(agentError);
    if (!ownedAgent) {
      return fail('This camera runtime is linked to another workspace.', 409, 'wrong_workspace');
    }
    const [cameraResult, roomResult, siblingResult] = await Promise.all([
      supabase
        .from('cameras')
        .select(
          'id, room_id, device_info, mac_address, ip_address, status, rtsp_url, onvif_service_url, onvif_profile_token, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
        )
        .eq('organization_id', session.organizationId)
        .eq('agent_ref', parsed.data.agent_id)
        .order('created_at', { ascending: true })
        .range(0, SETUP_ROW_LIMIT),
      supabase
        .from('rooms')
        .select('id, name, locations(name)')
        .eq('organization_id', session.organizationId)
        .order('name', { ascending: true })
        .range(0, SETUP_ROW_LIMIT),
      // Security cameras in this org owned by a DIFFERENT Helper, so the setup
      // page can tell "managed by another (online) Camera Helper" apart from
      // adoptable leftovers of a dead install. neq excludes agent_ref = null,
      // which is what we want: helperless manual cameras have no owner to show.
      supabase
        .from('cameras')
        .select(
          'id, agent_ref, status, device_info, ip_address, mac_address, owner:agents!cameras_agent_ref_fkey(status, last_heartbeat_at)',
        )
        .eq('organization_id', session.organizationId)
        .eq('connection_type', 'rtsp')
        .neq('agent_ref', parsed.data.agent_id)
        .range(0, SETUP_ROW_LIMIT),
    ]);

    if (cameraResult.error) return failInternal(cameraResult.error);
    if (roomResult.error) return failInternal(roomResult.error);
    if (siblingResult.error) return failInternal(siblingResult.error);
    if (
      (cameraResult.data?.length ?? 0) > SETUP_ROW_LIMIT ||
      (roomResult.data?.length ?? 0) > SETUP_ROW_LIMIT ||
      (siblingResult.data?.length ?? 0) > SETUP_ROW_LIMIT
    ) {
      return fail('Camera setup has too many rows to load safely.', 422, 'page_limit_exceeded');
    }

    const cameraIds = (cameraResult.data ?? []).map((camera) => camera.id);
    const zoneResult =
      cameraIds.length > 0
        ? await supabase
            .from('zones')
            .select('camera_id, bounding_box, created_at')
            .eq('organization_id', session.organizationId)
            .eq('label', MONITORING_AREA_LABEL)
            .in('camera_id', cameraIds)
            .order('created_at', { ascending: true })
        : { data: [], error: null };
    if (zoneResult.error) return failInternal(zoneResult.error);

    const assignableRooms = ((roomResult.data ?? []) as SetupRoomRow[]).filter(
      (room) => !isReservedRoomName(room.name),
    );
    const areaByCamera = new Map<string, unknown>();
    for (const zone of zoneResult.data ?? []) {
      if (!zone.camera_id || areaByCamera.has(zone.camera_id)) continue;
      areaByCamera.set(zone.camera_id, zone.bounding_box);
    }

    return ok({
      cameras: (cameraResult.data ?? [])
        .filter((camera) => !deviceInfoText(camera.device_info, 'reassociated_to'))
        .map((camera) => {
          const room = camera.rooms;
          const area = boundingBoxSchema.safeParse(areaByCamera.get(camera.id));
          const snapshot = cameraReconnectSnapshot(camera);
          return {
            id: camera.id,
            room_id: camera.room_id,
            device_info: camera.device_info,
            mac_address: camera.mac_address,
            ip_address: camera.ip_address,
            status: camera.status,
            reconnect_snapshot: snapshot,
            reconnect_allowed: canReconnectSavedCamera(snapshot),
            // The helper's setup page hides these, so it agrees with the Cameras page.
            dismissed: isSetupDismissed(camera.device_info),
            label: cameraDisplayName(room, camera.id),
            room_name: room?.name ?? null,
            monitoring_box: area.success ? area.data : null,
          };
        }),
      // The building tells apart two rooms with one name (Helper 0.3.22 shows
      // "Building · Room" when rooms span buildings; older Helpers ignore it).
      rooms: assignableRooms.map(({ id, name, locations }) => ({
        id,
        name,
        building_name: (Array.isArray(locations) ? locations[0] : locations)?.name ?? null,
      })),
      other_cameras: ((siblingResult.data ?? []) as unknown as SiblingCameraRow[]).map(
        (camera) => ({
          id: camera.id,
          ip_address: camera.ip_address,
          mac_address: camera.mac_address,
          owner_online: isCameraOwnerOnline(camera.owner),
          view_assertion:
            canViewSiblingCamera(camera, parsed.data.agent_id) && camera.agent_ref
              ? createCameraViewAssertion(
                  {
                    agent_id: parsed.data.agent_id,
                    organization_id: session.organizationId,
                    user_id: session.userId,
                    camera_id: camera.id,
                    owner_agent_id: camera.agent_ref,
                  },
                  getEnv().SUPABASE_SERVICE_ROLE_KEY,
                ).assertion
              : null,
        }),
      ),
    });
  } catch (error) {
    return fromError(error);
  }
}
