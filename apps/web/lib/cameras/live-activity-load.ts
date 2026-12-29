import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadAgentRecognitionHealth } from '@/lib/agent/health-store';
import { readStopReason } from '@/lib/agent/heartbeat-telemetry';
import { buildCameraHub, type CameraHubInput } from '@/lib/cameras/camera-hub';
import { deviceInfoText, isSetupDismissed, monitoringResumedAt } from '@/lib/cameras/device-info';
import { CAMERA_STALE_WINDOW_MS } from '@/lib/cameras/liveness';
import {
  buildLiveActivityEvents,
  LIVE_ACTIVITY_CAMERA_LIMIT,
  LIVE_ACTIVITY_MAX_AGE_MS,
  type CameraLiveActivity,
  type LiveActivityChange,
  type LiveActivityResult,
} from './live-activity';

interface CameraRow {
  id: string;
  room_id: string | null;
  created_at: string;
  status: string;
  connection_type: string;
  frame_egress_acknowledged_at: string | null;
  frame_egress_acknowledged_by: string | null;
  frame_egress_consent_version: string | null;
  agent_ref: string | null;
  last_seen_at: string | null;
  last_capture_failure_at: string | null;
  last_capture_failure_reason: string | null;
  device_info: unknown;
  recent: ResultRow[];
  latest: Pick<ResultRow, 'captured_at' | 'status' | 'summary'>[];
}
interface ResultRow extends Omit<LiveActivityResult, 'camera_label' | 'room_id' | 'room_name'> {
  source_room_id: string | null;
}
const RESULT_LIMIT = 6;
const LEDGER_LIMIT = 100;

function checked<T>(result: { data: T | null; error: { message: string } | null }): T | null {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

/** Metadata only. Embedded limits apply per camera, without one request per camera. */
export async function loadCameraLiveActivity(
  sb: Pick<SupabaseClient<Database>, 'from'>,
  organizationId: string,
  cameraIds: readonly string[],
  policy: {
    minimumVersion: string | null;
    hostedInferenceEnabled: boolean;
    /** The workspace's AI credit is used up, so no movement a camera sees is named. */
    aiCreditExhausted?: boolean;
  },
  signal: AbortSignal,
  now = new Date(),
): Promise<CameraLiveActivity | null> {
  const ids = [...new Set(cameraIds)];
  if (ids.length === 0 || ids.length > LIVE_ACTIVITY_CAMERA_LIMIT) return null;
  const since = new Date(now.getTime() - LIVE_ACTIVITY_MAX_AGE_MS).toISOString();
  const cameras = (checked(
    await sb
      .from('cameras')
      .select(
        `id,room_id,created_at,status,connection_type,frame_egress_acknowledged_at,frame_egress_acknowledged_by,frame_egress_consent_version,agent_ref,last_seen_at,last_capture_failure_at,last_capture_failure_reason,device_info,
      recent:inference_results!inference_results_camera_id_fkey(id,camera_id,source_room_id,captured_at,created_at,status,summary,pending_deltas,thumbnail_path),
      latest:inference_results!inference_results_camera_id_fkey(captured_at,status,summary)`,
      )
      .eq('organization_id', organizationId)
      .in('id', ids)
      .eq('connection_type', 'rtsp')
      .eq('recent.organization_id', organizationId)
      .eq('latest.organization_id', organizationId)
      .gte('recent.captured_at', since)
      .gte('recent.created_at', since)
      .order('created_at', { referencedTable: 'recent', ascending: false })
      .order('id', { referencedTable: 'recent', ascending: false })
      .limit(RESULT_LIMIT, { referencedTable: 'recent' })
      // Match the hub's longer health window without reading old event history.
      .gte('latest.captured_at', new Date(now.getTime() - CAMERA_STALE_WINDOW_MS).toISOString())
      .order('captured_at', { referencedTable: 'latest', ascending: false })
      .limit(1, { referencedTable: 'latest' })
      .limit(LIVE_ACTIVITY_CAMERA_LIMIT)
      .abortSignal(signal),
  ) ?? []) as unknown as CameraRow[];
  if (
    cameras.length !== ids.length ||
    cameras.some(
      (camera) =>
        isSetupDismissed(camera.device_info) ||
        Boolean(deviceInfoText(camera.device_info, 'removed_at')) ||
        Boolean(deviceInfoText(camera.device_info, 'reassociated_to')),
    )
  )
    return null;

  const agentIds = [
    ...new Set(cameras.flatMap((camera) => (camera.agent_ref ? [camera.agent_ref] : []))),
  ];
  const roomIds = [
    ...new Set(cameras.flatMap((camera) => (camera.room_id ? [camera.room_id] : []))),
  ];
  const [agentRead, roomRead, health] = await Promise.all([
    agentIds.length
      ? sb
          .from('agents')
          .select('id,status,agent_version,last_heartbeat_at,last_stopped_at,last_stop_reason')
          .eq('organization_id', organizationId)
          .in('id', agentIds)
          .limit(LIVE_ACTIVITY_CAMERA_LIMIT)
          .abortSignal(signal)
      : Promise.resolve({ data: [], error: null }),
    roomIds.length
      ? sb
          .from('rooms')
          .select('id,name')
          .eq('organization_id', organizationId)
          .in('id', roomIds)
          .limit(LIVE_ACTIVITY_CAMERA_LIMIT)
          .abortSignal(signal)
      : Promise.resolve({ data: [], error: null }),
    // The hub's own read, so the two never disagree about "watching".
    loadAgentRecognitionHealth(sb, organizationId, {
      agentIds,
      limit: LIVE_ACTIVITY_CAMERA_LIMIT,
      signal,
    }),
  ]);
  const agents = checked(agentRead) ?? [];
  const rooms = checked(roomRead) ?? [];
  const results = cameras.flatMap((camera) => camera.recent);
  const changes: LiveActivityChange[] = [];
  // Cap each IN list below the proxy URL limit; refuse a truncated ledger rather than invent a total.
  const resultIds = results.map((result) => result.id);
  for (let offset = 0; offset < resultIds.length; offset += LEDGER_LIMIT) {
    const read =
      checked(
        await sb
          .from('inventory_changes')
          .select(
            'id,inference_result_id,inventory_item_id,quantity_delta,created_at,undo_of_change_id',
          )
          .eq('organization_id', organizationId)
          .in('inference_result_id', resultIds.slice(offset, offset + LEDGER_LIMIT))
          .is('undo_of_change_id', null)
          .limit(LEDGER_LIMIT + 1)
          .abortSignal(signal),
      ) ?? [];
    if (read.length > LEDGER_LIMIT)
      throw new Error('Camera activity ledger read exceeded its bound');
    changes.push(...(read as LiveActivityChange[]));
  }
  const undos: Pick<LiveActivityChange, 'undo_of_change_id' | 'created_at'>[] = [];
  const itemNames = new Map<string, string>();
  for (let offset = 0; offset < changes.length; offset += LEDGER_LIMIT) {
    const batch = changes.slice(offset, offset + LEDGER_LIMIT);
    const [undoRead, itemRead] = await Promise.all([
      sb
        .from('inventory_changes')
        .select('undo_of_change_id,created_at')
        .eq('organization_id', organizationId)
        .in(
          'undo_of_change_id',
          batch.map((change) => change.id),
        )
        .limit(LEDGER_LIMIT + 1)
        .abortSignal(signal),
      sb
        .from('inventory_items')
        .select('id,display_name')
        .eq('organization_id', organizationId)
        .in('id', [...new Set(batch.map((change) => change.inventory_item_id))])
        .limit(LEDGER_LIMIT)
        .abortSignal(signal),
    ]);
    const undoRows = checked(undoRead) ?? [];
    if (undoRows.length > LEDGER_LIMIT)
      throw new Error('Camera activity undo read exceeded its bound');
    undos.push(...undoRows);
    for (const item of checked(itemRead) ?? []) itemNames.set(item.id, item.display_name ?? '');
  }
  const hubInput: CameraHubInput = {
    now,
    minimumAgentVersion: policy.minimumVersion,
    hostedInferenceEnabled: policy.hostedInferenceEnabled,
    aiCreditExhausted: policy.aiCreditExhausted,
    agents: agents.map((agent) => ({
      id: agent.id,
      status: agent.status,
      version: agent.agent_version,
      lastHeartbeatAt: agent.last_heartbeat_at,
      recognition: health.get(agent.id),
      lastStoppedAt: agent.last_stopped_at,
      lastStopReason:
        agent.last_stop_reason === null ? null : readStopReason(agent.last_stop_reason),
    })),
    rooms,
    cameras: cameras.map((camera) => ({
      id: camera.id,
      roomId: camera.room_id,
      createdAt: camera.created_at,
      status: camera.status,
      connectionType: camera.connection_type,
      clipConsentCurrent: hasCurrentClipConsent(camera),
      agentRef: camera.agent_ref,
      lastSeenAt: camera.last_seen_at,
      lastCaptureFailureAt: camera.last_capture_failure_at,
      lastCaptureFailureReason: camera.last_capture_failure_reason,
      monitoringResumedAt: monitoringResumedAt(camera.device_info),
    })),
    latestInferences: cameras.flatMap((camera) => {
      const latest = camera.latest[0];
      if (!latest) return [];
      const summary = latest.summary;
      const error =
        summary && typeof summary === 'object' && !Array.isArray(summary)
          ? (summary as Record<string, unknown>).error
          : null;
      return [
        {
          cameraId: camera.id,
          capturedAt: latest.captured_at,
          status: latest.status,
          error: typeof error === 'string' && error.trim() ? error.trim().slice(0, 240) : null,
        },
      ];
    }),
    pendingReviewCounts: {},
  };
  const hub = buildCameraHub(hubInput);
  return {
    organizationId,
    observedAt: now.toISOString(),
    cameras: cameras.map((camera) => {
      const status = hub.cameras.find((entry) => entry.id === camera.id);
      const state =
        status?.state === 'paused'
          ? 'paused'
          : !policy.hostedInferenceEnabled
            ? 'not_processing'
            : status?.state === 'connected' || status?.state === 'monitoring'
              ? 'watching'
              : 'not_processing';
      return {
        cameraId: camera.id,
        state,
        events:
          state === 'watching'
            ? buildLiveActivityEvents(
                results
                  .filter(
                    (result) =>
                      result.camera_id === camera.id && result.source_room_id === camera.room_id,
                  )
                  .map((result) => ({
                    ...result,
                    camera_label: status?.label ?? null,
                    room_id: result.source_room_id,
                    room_name: status?.room?.name ?? null,
                    thumbnail_url: null,
                  })),
                changes,
                undos,
                itemNames,
                now.getTime(),
              )
            : [],
      };
    }),
  };
}
