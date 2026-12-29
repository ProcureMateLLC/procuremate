import type { HostedInferenceAnswer } from '@/lib/camera/hosted-inference';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadCreditState } from '@/lib/ai-credit/balance-load';
import { loadAgentRecognitionHealth } from '@/lib/agent/health-store';
import { readStopReason } from '@/lib/agent/heartbeat-telemetry';
import { logger } from '@/lib/logger';
import { placementSince, sceneSince, type PlacementSummary } from '@/lib/cameras/placement-health';
import { buildCameraHub, type CameraHubModel } from '@/lib/cameras/camera-hub';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';
import {
  LAST_REPORTED_AT_KEY,
  deviceInfoText,
  isSetupDismissed,
  monitoringResumedAt,
} from '@/lib/cameras/device-info';
import {
  VISIBLE_CAMERA_EVENT_FILTER,
  evidenceRetentionCutoffIso,
} from '@/lib/cameras/event-visibility';
import {
  inferenceReviewSourceFilter,
  PENDING_INFERENCE_READ_LIMIT,
  isUnrecognizedChange,
  isReviewableInferenceContent,
} from '@/lib/agent/result-routing';

interface Sb {
  from: SupabaseClient['from'];
  rpc: SupabaseClient<Database>['rpc'];
}

interface AgentRow {
  id: string;
  status: string;
  agent_version: string | null;
  last_heartbeat_at: string | null;
  last_stopped_at: string | null;
  last_stop_reason: string | null;
}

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
  brand: string | null;
  model: string | null;
  device_info: unknown;
}

interface RoomRow {
  id: string;
  name: string;
}

interface InferenceObservationRow {
  camera_id: string;
  captured_at: string;
  status: string;
  summary: unknown;
}

interface WebcamObservationRow {
  camera_id: string;
  triggered_at: string;
  status: string;
}

interface PendingObservationRow {
  camera_id: string;
  summary?: unknown;
  pending_deltas?: unknown[] | null;
}

interface PendingWebcamRow {
  camera_id: string;
  detections: unknown;
}

/**
 * Whether the inventory review page can show this webcam event at all: it builds
 * webcam cards only from detections that name an item (`getPendingDetectionsForOrg`).
 * Retired browser capture saved snapshots with no detections, and counting those
 * offered a Review button that opened a page with nothing in it.
 */
function hasItemDetection(detections: unknown): boolean {
  return (
    Array.isArray(detections) &&
    detections.some((detection: unknown) => {
      const itemId = (detection as { inventory_item_id?: unknown } | null)?.inventory_item_id;
      return typeof itemId === 'string' && itemId !== '';
    })
  );
}

export async function loadCameraHub(
  sb: Sb,
  organizationId: string,
  minimumAgentVersion: string | null,
  hostedInference: HostedInferenceAnswer,
  now = new Date(),
): Promise<CameraHubModel> {
  const [agentsResult, camerasResult, roomsResult, credit, health] = await Promise.all([
    sb
      .from('agents')
      .select('id, status, agent_version, last_heartbeat_at, last_stopped_at, last_stop_reason')
      .eq('organization_id', organizationId),
    sb
      .from('cameras')
      .select(
        'id, room_id, created_at, status, connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version, agent_ref, last_seen_at, last_capture_failure_at, last_capture_failure_reason, brand, model, device_info',
      )
      .eq('organization_id', organizationId)
      .order('id'),
    sb.from('rooms').select('id, name').eq('organization_id', organizationId).order('name'),
    // The clip reader's own credit check; a failed read fails open, never "used up".
    loadCreditState(sb, organizationId),
    loadAgentRecognitionHealth(sb, organizationId),
  ]);
  throwIfError(agentsResult.error);
  throwIfError(camerasResult.error);
  throwIfError(roomsResult.error);

  const cameras = (camerasResult.data ?? []) as CameraRow[];
  const [observations, placementSummaries] = await Promise.all([
    loadObservations(sb, organizationId, cameras),
    loadPlacementSummaries(
      sb,
      organizationId,
      // Only a camera that can be watching can warn. Discovered and dismissed rows
      // stay in the table, and the function refuses more than 200 ids at once, so
      // sending every row would cost a large subnet its warning entirely.
      cameras
        .filter(
          (camera) =>
            camera.connection_type === 'rtsp' &&
            camera.status === 'active' &&
            camera.room_id !== null &&
            camera.agent_ref !== null,
        )
        .map((camera) => camera.id),
      now,
    ),
  ]);

  return buildCameraHub({
    now,
    minimumAgentVersion,
    hostedInferenceEnabled: hostedInference.enabled,
    inferenceDisabledReason: hostedInference.reason,
    aiCreditExhausted: credit.blocked,
    agents: ((agentsResult.data ?? []) as AgentRow[]).map((agent) => ({
      id: agent.id,
      status: agent.status,
      version: agent.agent_version,
      lastHeartbeatAt: agent.last_heartbeat_at,
      recognition: health.get(agent.id),
      lastStoppedAt: agent.last_stopped_at,
      lastStopReason:
        agent.last_stop_reason === null ? null : readStopReason(agent.last_stop_reason),
    })),
    cameras: cameras.map((camera) => ({
      id: camera.id,
      status: camera.status,
      connectionType: camera.connection_type,
      clipConsentCurrent: hasCurrentClipConsent(camera),
      roomId: camera.room_id,
      createdAt: camera.created_at,
      agentRef: camera.agent_ref,
      lastSeenAt: camera.last_seen_at,
      lastCaptureFailureAt: camera.last_capture_failure_at,
      lastCaptureFailureReason: camera.last_capture_failure_reason,
      monitoringResumedAt: monitoringResumedAt(camera.device_info),
      setupDismissed: isSetupDismissed(camera.device_info),
      removedRoomName: deviceInfoText(camera.device_info, 'removed_room_name'),
      brand: camera.brand,
      model: camera.model,
      lastReportedAt: deviceInfoText(camera.device_info, LAST_REPORTED_AT_KEY),
    })),
    rooms: ((roomsResult.data ?? []) as RoomRow[]).map((room) => ({
      id: room.id,
      name: room.name,
    })),
    latestInferences: observations.flatMap((observation) =>
      observation.latest ? [observation.latest] : [],
    ),
    pendingReviewCounts: Object.fromEntries(
      observations.map((observation) => [observation.cameraId, observation.pendingCount]),
    ),
    unrecognizedCounts: Object.fromEntries(
      observations.map((observation) => [observation.cameraId, observation.unrecognizedCount]),
    ),
    placementSummaries,
  });
}

/**
 * The placement counters for "Check camera position". Home, Settings, setup,
 * the phone and Argus all load this hub, so a database without the function,
 * schema-cache lag or a fault means no warning, never a failed page.
 */
async function loadPlacementSummaries(
  sb: Sb,
  organizationId: string,
  cameraIds: string[],
  now: Date,
): Promise<PlacementSummary[]> {
  if (cameraIds.length === 0) return [];
  try {
    const { data, error } = await sb.rpc('camera_placement_summary', {
      p_camera_ids: cameraIds,
      p_since: placementSince(now).toISOString(),
      p_scene_since: sceneSince(now).toISOString(),
    });
    if (error) {
      logger.warn('camera placement summary unavailable', {
        organization_id: organizationId,
        code: error.code ?? null,
      });
      return [];
    }
    return (data ?? []).map((row) => ({
      cameraId: row.camera_id,
      monitoredSeconds: Number(row.monitored_seconds),
      windowsInsidePalm: Number(row.windows_inside_palm),
      windowsRejected: Number(row.windows_rejected),
      reachesSent: Number(row.reaches_sent),
      sceneChecksMoved: Number(row.scene_checks_moved),
      sceneChecksSteady: Number(row.scene_checks_steady),
    }));
  } catch (error) {
    logger.warn('camera placement summary unavailable', {
      organization_id: organizationId,
      code: error instanceof Error ? error.name : 'unknown',
    });
    return [];
  }
}

async function loadObservations(sb: Sb, organizationId: string, cameras: CameraRow[]) {
  if (cameras.length === 0) return [];
  const cameraIds = cameras.map((camera) => camera.id);
  // The latest event is read per camera with no age cutoff: a 15-minute window
  // here turned any older activity into "no events yet", and one busy camera in
  // a batched read could starve a quiet one of its history. A limit-1 read per
  // camera per source is the one shape that guarantees each camera's true
  // latest; cameras per org are single digits, so this stays a handful of
  // indexed reads. Recency itself is judged in buildCameraHub, not here.
  // Only retired browser cameras (webcam, phone) ever wrote the legacy
  // `camera_events` table, and nothing writes it now, so a network camera never
  // asks it: on every page load and timed refresh those reads came back empty.
  const browserCameraIds = cameras
    .filter((camera) => isBrowserCameraConnectionType(camera.connection_type))
    .map((camera) => camera.id);
  const [latestInference, latestWebcam, pendingInference, pendingWebcam] = await Promise.all([
    Promise.all(
      cameraIds.map((cameraId) =>
        sb
          .from('inference_results')
          .select('camera_id, captured_at, status, summary')
          .eq('organization_id', organizationId)
          .eq('camera_id', cameraId)
          .order('captured_at', { ascending: false })
          .limit(1),
      ),
    ),
    Promise.all(
      browserCameraIds.map((cameraId) =>
        sb
          .from('camera_events')
          .select('camera_id, triggered_at, status')
          .eq('organization_id', organizationId)
          .eq('camera_id', cameraId)
          .or(VISIBLE_CAMERA_EVENT_FILTER)
          .order('triggered_at', { ascending: false })
          .limit(1),
      ),
    ),
    // Mirrors the inventory queue's reads exactly: imagery-era rows need their
    // stored photo (PM-457) while text-contract rows (PM-449) surface on their
    // content — a camera row must count exactly what the queue will show.
    sb
      .from('inference_results')
      .select('camera_id, summary, pending_deltas')
      .eq('organization_id', organizationId)
      .in('camera_id', cameraIds)
      .eq('status', 'needs_review')
      .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso()))
      .order('captured_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(PENDING_INFERENCE_READ_LIMIT),
    browserCameraIds.length === 0
      ? Promise.resolve({ data: [], error: null })
      : sb
          .from('camera_events')
          .select('camera_id, detections')
          .eq('organization_id', organizationId)
          .in('camera_id', browserCameraIds)
          .eq('status', 'needs_review')
          .not('snapshot_url', 'is', null)
          .gte('created_at', evidenceRetentionCutoffIso()),
  ]);
  for (const result of [...latestInference, ...latestWebcam, pendingInference, pendingWebcam]) {
    throwIfError(result.error);
  }

  const latestByCamera = new Map<
    string,
    { cameraId: string; capturedAt: string; status: string; error: string | null }
  >();
  for (const row of latestInference.flatMap(
    (result) => (result.data ?? []) as InferenceObservationRow[],
  )) {
    keepLatest(latestByCamera, {
      cameraId: row.camera_id,
      capturedAt: row.captured_at,
      status: row.status,
      error: summaryError(row.summary),
    });
  }
  for (const row of latestWebcam.flatMap(
    (result) => (result.data ?? []) as WebcamObservationRow[],
  )) {
    keepLatest(latestByCamera, {
      cameraId: row.camera_id,
      capturedAt: row.triggered_at,
      status: row.status,
      error: null,
    });
  }

  const pendingByCamera = new Map<string, number>();
  const unrecognizedByCamera = new Map<string, number>();
  const pendingRows = (pendingInference.data ?? []) as PendingObservationRow[];
  const actionableInference = pendingRows.filter((row) =>
    isReviewableInferenceContent({
      summary: row.summary,
      pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
    }),
  );
  // Same rows, same predicate family: what the queue hides as "matched nothing"
  // is what the camera row explains, so the two can never disagree.
  for (const row of pendingRows) {
    if (
      isUnrecognizedChange(row.summary, Array.isArray(row.pending_deltas) ? row.pending_deltas : [])
    ) {
      unrecognizedByCamera.set(row.camera_id, (unrecognizedByCamera.get(row.camera_id) ?? 0) + 1);
    }
  }
  const actionableWebcam = ((pendingWebcam.data ?? []) as PendingWebcamRow[]).filter((row) =>
    hasItemDetection(row.detections),
  );
  for (const row of [...actionableInference, ...actionableWebcam]) {
    pendingByCamera.set(row.camera_id, (pendingByCamera.get(row.camera_id) ?? 0) + 1);
  }

  return cameras.map((camera) => ({
    cameraId: camera.id,
    latest: latestByCamera.get(camera.id) ?? null,
    pendingCount: pendingByCamera.get(camera.id) ?? 0,
    unrecognizedCount: unrecognizedByCamera.get(camera.id) ?? 0,
  }));
}

function keepLatest<T extends { cameraId: string; capturedAt: string }>(
  latest: Map<string, T>,
  candidate: T,
): void {
  const current = latest.get(candidate.cameraId);
  if (!current || Date.parse(candidate.capturedAt) > Date.parse(current.capturedAt)) {
    latest.set(candidate.cameraId, candidate);
  }
}

function summaryError(summary: unknown): string | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const value = (summary as Record<string, unknown>).error;
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 240) : null;
}

function throwIfError(error: { message?: string } | null): void {
  if (error) {
    throw new Error(error.message?.trim() ? error.message : 'Camera status could not be loaded');
  }
}
