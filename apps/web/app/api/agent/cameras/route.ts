import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { fail, failInternal, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { TRIAL_CAMERA_HELPER_VERSION } from '@/lib/camera/setup-access';
import { MONITORING_AREA_LABEL, monitoringConfigRevision } from '@/lib/cameras/monitoring-area';
import { cameraStaleCutoff, isMonitoringResumeTimestamp } from '@/lib/cameras/liveness';
import { monitoringResumedAt } from '@/lib/cameras/device-info';
import { boundingBoxSchema } from '@/lib/validation/schemas';
import { logger } from '@/lib/logger';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { isAgentVersionSupported } from '@/lib/camera/availability';

export const dynamic = 'force-dynamic';

/**
 * GET /api/agent/cameras — the monitoring configuration the helper should be
 * enforcing right now.
 *
 * This closes a gap that made a privacy control look adjustable when it was not.
 * The rectangle that actually crops frames lived only in the helper's local
 * `ConnectedCameraStore`, written once during the connect wizard. The web app
 * kept its own copy in `zones` and let an admin edit it — but nothing ever
 * carried that edit back to the machine doing the cropping. Widening or
 * narrowing the watched area in the browser changed a database row and nothing
 * else, including nothing about which pixels left the building.
 *
 * The cloud copy is now authoritative and the helper reconciles to it each
 * cycle. Cameras are returned even when their area is unset (`monitoring_box:
 * null`) so the helper can distinguish "not configured" — stop watching — from
 * "this camera is no longer mine", which is simply absence from this list.
 *
 * "Mine" is deliberately a little wider than `agent_ref`: a camera nobody has
 * decoded a frame from inside `CAMERA_STALE_WINDOW_MS` is *claimable*, and its
 * config is handed to every helper in the org so one that holds the camera
 * locally can start a worker, prove a frame, and take ownership on its next
 * heartbeat. Without this, a camera stuck on a live-but-silent helper (an old
 * version that cannot report frames, a machine whose camera went dark) could
 * never be watched by anyone else — its config was never sent, so no worker
 * ever ran to produce the proof. The helper ignores entries for cameras it does
 * not hold, and a camera that is being watched stays exclusive to its owner.
 */
export async function GET(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'cameras', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401, 'unauthorized');
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  const sb = createServiceRoleClient();
  let monitoringAccessExpiresAt: string | null = null;
  try {
    const access = await loadCameraPlanAccess(sb, agent.organizationId);
    if (!access.allowed) return ok({ cameras: [] });
    monitoringAccessExpiresAt = access.trialEndsAt;
    if (
      monitoringAccessExpiresAt &&
      // A trial-only camera goes only to a Helper that stops at the trial deadline
      // while offline (Release B). Installed 0.3.18 Helpers predate that.
      !isAgentVersionSupported(
        req.headers.get('x-procuremate-agent-version'),
        TRIAL_CAMERA_HELPER_VERSION,
      )
    ) {
      return ok({ cameras: [] });
    }
  } catch (error) {
    return failInternal(error, 503);
  }
  // Owned, or claimable (no real frame from anyone inside the stale window).
  // Same cutoff arithmetic as the heartbeat's claim, so a camera this route
  // hands out is exactly one the heartbeat will let the helper take.
  const { data: cameras, error: camerasError } = await sb
    .from('cameras')
    .select(
      'id, room_id, status, device_info, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
    )
    .eq('organization_id', agent.organizationId)
    .eq('connection_type', 'rtsp')
    .or(
      `agent_ref.eq.${agent.agentId},last_seen_at.is.null,last_seen_at.lt.${cameraStaleCutoff()}`,
    );
  if (camerasError) return failInternal(camerasError);

  const active = (cameras ?? []).filter(
    (camera) => camera.status === 'active' && hasCurrentClipConsent(camera),
  );
  if (active.length === 0) return ok({ cameras: [] });
  const cameraIds = active.map((camera) => camera.id);

  const [roomsResult, zonesResult] = await Promise.all([
    sb
      .from('rooms')
      .select('id, name, camera_stock_state(capture_epoch)')
      .eq('organization_id', agent.organizationId)
      .in('id', [...new Set(active.flatMap((camera) => (camera.room_id ? [camera.room_id] : [])))]),
    sb
      .from('zones')
      .select('camera_id, bounding_box, created_at')
      .eq('organization_id', agent.organizationId)
      .eq('label', MONITORING_AREA_LABEL)
      .in('camera_id', cameraIds)
      .order('created_at', { ascending: true }),
  ]);
  if (roomsResult.error) return failInternal(roomsResult.error);
  if (zonesResult.error) return failInternal(zonesResult.error);

  const roomById = new Map<string, { id: string; name: string; captureEpoch?: string | null }>();
  for (const room of roomsResult.data ?? []) {
    roomById.set(room.id, {
      id: room.id,
      name: room.name,
      captureEpoch: room.camera_stock_state?.capture_epoch,
    });
  }

  // Oldest wins, matching what the monitoring-area writer updates in place.
  const boxByCamera = new Map<string, unknown>();
  for (const zone of zonesResult.data ?? []) {
    if (!zone.camera_id || boxByCamera.has(zone.camera_id)) continue;
    boxByCamera.set(zone.camera_id, zone.bounding_box);
  }

  return ok({
    cameras: active.flatMap((camera) => {
      const room = camera.room_id ? roomById.get(camera.room_id) : undefined;
      // A camera with no ordinary room is not eligible for inference at all
      // (`loadOwnedActiveAgentCamera` refuses it), so telling the helper to watch
      // it would only produce evidence the ingest route rejects.
      if (!room || isReservedRoomName(room.name)) return [];
      // Validate on the way out. The column is jsonb and an out-of-range box
      // would make the helper crop outward into the wider field of view — the
      // one thing `NormalizedBox` exists to prevent — so a malformed row is
      // reported as "no area configured" instead.
      const parsed = boundingBoxSchema.safeParse(boxByCamera.get(camera.id));
      const monitoringBox = parsed.success ? parsed.data : null;
      const resumedAt = monitoringResumedAt(camera.device_info);
      return [
        {
          camera_id: camera.id,
          ...(monitoringAccessExpiresAt
            ? { monitoring_access_expires_at: monitoringAccessExpiresAt }
            : {}),
          room_id: room.id,
          // Omit legacy absence; malformed stored metadata stays present so the
          // Helper fails closed instead of treating the camera as never resumed.
          ...(resumedAt !== undefined
            ? { monitoring_resumed_at: isMonitoringResumeTimestamp(resumedAt) ? resumedAt : '' }
            : {}),
          monitoring_box: monitoringBox,
          monitoring_config_revision: monitoringBox
            ? monitoringConfigRevision(room.id, monitoringBox, room.captureEpoch)
            : null,
          // Retired with on-device embedding matching. Older Helpers interpret
          // null as "no local catalog"; keep the strict wire shape unchanged.
          catalog_version: null,
        },
      ];
    }),
  });
}
