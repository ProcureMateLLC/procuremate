import { after, type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { heartbeatSchema } from '@/lib/agent/schemas';
import { readLossCounters, readParkedResults } from '@/lib/agent/loss-counters';
import { PAUSE_CONFIRM_MIN_DELAY_MS, pausedCamerasToConfirm } from '@/lib/agent/pause-confirmation';
import {
  placementCameraIds,
  placementEvents,
  type PlacementEvents,
} from '@/lib/agent/camera-trigger';
import {
  agentCountersFromHeartbeat,
  buildLifecycle,
  clampCounterMap,
  readCameraCounters,
  readPreviousExit,
  readQueuedResults,
  readRunId,
  readStopReason,
} from '@/lib/agent/heartbeat-telemetry';
import { buildAgentHealthRow } from '@/lib/agent/health';
import { recordAgentHealth } from '@/lib/agent/health-store';
import { asksRecognitionRecheck } from '@/lib/agent/recognition-recheck';
import { getEnv } from '@/lib/env';
import { ok, fail, fromError, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { readBoundedBody } from '@/lib/api/read-bounded-body';
import { cameraStaleCutoff, isMonitoringResumeTimestamp } from '@/lib/cameras/liveness';

export const dynamic = 'force-dynamic';
// Four bounded UUID lists and optional per-camera resume proof fit without
// allowing an unbounded metadata payload.
const MAX_HEARTBEAT_BODY_BYTES = 64 * 1024;
// Marker predicates live in the PostgREST URL. Keep each write well below proxy
// URL limits even when every camera has its own resume timestamp.
const CAMERA_WRITE_BATCH_SIZE = 40;
// Heartbeat counter fields and the log line each one's new counts go to.
const LOSS_COUNTER_LOGS = [
  ['silent_losses', 'agent camera silent losses'],
  ['questions_by_cause', 'agent camera questions by cause'],
] as const;

function resumeProofFilter(
  ids: readonly string[],
  markers: Record<string, string> | undefined,
): string {
  return [
    // JSON null is deliberately not SQL null: malformed present markers never
    // qualify as a legacy camera with no boundary.
    'device_info->monitoring_resumed_at.is.null',
    ...ids.flatMap((id) => {
      const marker = markers?.[id];
      return marker && isMonitoringResumeTimestamp(marker)
        ? [`and(id.eq.${id},device_info->>monitoring_resumed_at.eq."${marker}")`]
        : [];
    }),
  ].join(',');
}

function errorCode(error: unknown): string {
  return error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Za-z0-9_]{1,32}$/.test(error.code)
    ? error.code
    : 'unknown';
}

/**
 * Logs a Helper's view-moved and still-palm counts, but only for cameras that
 * belong to the agent's organization: the ids in the counters are the Helper's.
 */
async function logPlacementEvents(
  sb: ReturnType<typeof createServiceRoleClient>,
  owner: { agentId: string; organizationId: string },
  events: PlacementEvents,
  cameraIds: readonly string[],
): Promise<void> {
  const context = { agent_id: owner.agentId, organization_id: owner.organizationId };
  try {
    const { data, error } = await sb
      .from('cameras')
      .select('id')
      .eq('organization_id', owner.organizationId)
      .eq('connection_type', 'rtsp')
      .in('id', [...cameraIds]);
    if (error) throw error;
    const owned = new Set((data ?? []).map((camera) => camera.id.toLowerCase()));
    for (const event of events.viewMoved) {
      const cameraId = event.cameraId.toLowerCase();
      if (owned.has(cameraId)) {
        logger.warn('agent camera view moved', {
          ...context,
          camera_id: cameraId,
          scene_moves: event.count,
        });
      }
    }
    for (const event of events.stillPalms) {
      const cameraId = event.cameraId.toLowerCase();
      if (owned.has(cameraId)) {
        logger.warn('agent camera still palm ignored', {
          ...context,
          camera_id: cameraId,
          static_palms: event.count,
        });
      }
    }
  } catch (error) {
    logger.warn('agent camera placement events not checked', {
      ...context,
      code: errorCode(error),
    });
  }
}

export async function POST(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'heartbeat', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;
  try {
    const rawBody = await readBoundedBody(req, MAX_HEARTBEAT_BODY_BYTES);
    const payload =
      rawBody.byteLength === 0 ? {} : (JSON.parse(new TextDecoder().decode(rawBody)) as unknown);
    const body = heartbeatSchema.parse(payload);
    const offline = body.status === 'offline';
    const sb = createServiceRoleClient();
    const heartbeatAt = new Date().toISOString();
    const { error } = await sb
      .from('agents')
      .update({
        ...(offline ? {} : { last_heartbeat_at: heartbeatAt }),
        status: body.status ?? 'online',
        ...(body.agent_version ? { agent_version: body.agent_version } : {}),
      })
      .eq('id', agent.agentId);
    if (error) return failInternal(error);
    if (!offline && body.camera_ids?.length) {
      // Revocation deliberately preserves camera history and local camera state. A
      // re-paired Helper receives a new agent id, so let it reclaim only the exact
      // camera ids it still has locally and only from revoked identities in the
      // same organization. A live, watching Helper can never have its cameras
      // stolen here — only a silent one can, and only by proof (see below).
      const cameraIds = [...new Set(body.camera_ids)];
      const { data: revokedAgents, error: revokedError } = await sb
        .from('agents')
        .select('id')
        .eq('organization_id', agent.organizationId)
        .eq('status', 'revoked');
      if (revokedError) return failInternal(revokedError);
      const revokedAgentIds = (revokedAgents ?? []).map((row) => row.id);
      if (revokedAgentIds.length > 0) {
        const { error: relinkError } = await sb
          .from('cameras')
          .update({ agent_ref: agent.agentId })
          .eq('organization_id', agent.organizationId)
          .eq('connection_type', 'rtsp')
          .in('id', cameraIds)
          .in('agent_ref', revokedAgentIds);
        if (relinkError) return failInternal(relinkError);
      }
    }
    if (!offline && body.active_camera_ids?.length) {
      // A configured or rediscovered camera is not necessarily reachable. Only
      // IDs whose local monitor decoded a recent real frame carry any weight
      // here, and every filter below keeps that proof inside its tenant.
      const activeCameraIds = [...new Set(body.active_camera_ids)];

      // Claim first: a camera nobody has decoded a frame from inside the stale
      // window belongs to whichever helper proves one now. This is the only
      // way a camera escapes a live-but-silent owner — an older helper that
      // cannot report frames, or a machine whose camera went dark — without an
      // admin revoking anything. A watching owner keeps `last_seen_at` fresh
      // and can never be displaced; the liveness stamp right after seals the
      // claim in the same heartbeat so two helpers cannot trade it back and
      // forth. (`/api/agent/cameras` hands the config for stale cameras to any
      // helper that holds them locally, which is what lets a worker exist to
      // produce this proof in the first place.)
      for (let offset = 0; offset < activeCameraIds.length; offset += CAMERA_WRITE_BATCH_SIZE) {
        const ids = activeCameraIds.slice(offset, offset + CAMERA_WRITE_BATCH_SIZE);
        const resumeProof = resumeProofFilter(ids, body.camera_resume_markers);
        const { error: claimError } = await sb
          .from('cameras')
          .update({ agent_ref: agent.agentId })
          .eq('organization_id', agent.organizationId)
          .eq('connection_type', 'rtsp')
          .eq('status', 'active')
          .in('id', ids)
          .or(`last_seen_at.is.null,last_seen_at.lt.${cameraStaleCutoff(new Date(heartbeatAt))}`)
          .or(resumeProof);
        if (claimError) return failInternal(claimError);

        // Then refresh liveness — only for cameras this identity now owns.
        const { error: cameraHeartbeatError } = await sb
          .from('cameras')
          .update({ last_seen_at: heartbeatAt })
          .eq('organization_id', agent.organizationId)
          .eq('agent_ref', agent.agentId)
          .eq('connection_type', 'rtsp')
          .eq('status', 'active')
          .in('id', ids)
          // An earlier request may finish after a newer one. Preserve newer proof.
          .or(`last_seen_at.is.null,last_seen_at.lt.${heartbeatAt}`)
          // The boundary can change after the claim. Repeat it atomically with
          // this liveness write rather than trusting a preceding metadata read.
          .or(resumeProof);
        if (cameraHeartbeatError) return failInternal(cameraHeartbeatError);
      }
    }
    if (!offline && body.failed_camera_ids?.length) {
      // Only an explicit failure from the current owner can interrupt video.
      // Keep last_seen_at and agent_ref intact: they also govern ownership, and
      // omitting a camera from an old Helper's heartbeat is not failure evidence.
      const failedCameraIds = [...new Set(body.failed_camera_ids)];
      const loginRejected = new Set(body.login_rejected_camera_ids ?? []);
      // Stamp each reason together with its failure time. A newer generic report
      // (including an old Helper's) clears a previous login refusal atomically.
      for (const reason of [null, 'login_rejected'] as const) {
        const group = failedCameraIds.filter((id) => loginRejected.has(id) === (reason !== null));
        for (let offset = 0; offset < group.length; offset += CAMERA_WRITE_BATCH_SIZE) {
          const ids = group.slice(offset, offset + CAMERA_WRITE_BATCH_SIZE);
          const { error: captureFailureError } = await sb
            .from('cameras')
            .update({ last_capture_failure_at: heartbeatAt, last_capture_failure_reason: reason })
            .eq('organization_id', agent.organizationId)
            .eq('agent_ref', agent.agentId)
            .eq('connection_type', 'rtsp')
            .eq('status', 'active')
            .in('id', ids)
            .or(`last_capture_failure_at.is.null,last_capture_failure_at.lt.${heartbeatAt}`)
            .or(resumeProofFilter(ids, body.camera_resume_markers));
          if (captureFailureError) return failInternal(captureFailureError);
        }
      }
    }
    if (!offline && body.active_camera_ids !== undefined) {
      // Advisory evidence only. Old previews may not have these columns yet,
      // and a failed confirmation must never turn a heartbeat into a failure.
      try {
        const { data: paused, error: readError } = await sb
          .from('cameras')
          .select('id, paused_at')
          .eq('organization_id', agent.organizationId)
          .eq('agent_ref', agent.agentId)
          .eq('connection_type', 'rtsp')
          .eq('status', 'paused')
          .is('pause_confirmed_at', null);
        if (readError) throw readError;
        const ids = pausedCamerasToConfirm(
          (paused ?? []).map((camera) => ({ id: camera.id, pausedAt: camera.paused_at })),
          body.active_camera_ids,
          body.failed_camera_ids,
          new Date(heartbeatAt),
        );
        const cutoff = new Date(Date.parse(heartbeatAt) - PAUSE_CONFIRM_MIN_DELAY_MS).toISOString();
        for (let offset = 0; offset < ids.length; offset += CAMERA_WRITE_BATCH_SIZE) {
          const { error: writeError } = await sb
            .from('cameras')
            .update({ pause_confirmed_at: heartbeatAt })
            .eq('organization_id', agent.organizationId)
            .eq('agent_ref', agent.agentId)
            .eq('connection_type', 'rtsp')
            .eq('status', 'paused')
            .is('pause_confirmed_at', null)
            .in('id', ids.slice(offset, offset + CAMERA_WRITE_BATCH_SIZE))
            // A resume/re-pause after the SELECT creates a new boundary.
            .or('paused_at.is.null,paused_at.lte.' + cutoff);
          if (writeError) throw writeError;
        }
      } catch (error) {
        logger.warn('heartbeat pause confirmation not recorded', {
          agent_id: agent.agentId,
          code:
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            typeof error.code === 'string'
              ? error.code
              : 'unknown',
        });
      }
    }
    if ((body.dropped_results_since_report ?? 0) > 0) {
      logger.warn('agent offline buffer dropped results', {
        agent_id: agent.agentId,
        dropped_results_total: body.dropped_results_total ?? 0,
        dropped_results_since_report: body.dropped_results_since_report,
      });
    }
    // Logged only after every write succeeded, like dropped results above, so
    // counts a Helper resends after a failed heartbeat are logged once. A
    // malformed field is one warning, never a failed heartbeat.
    const malformedCounterFields: string[] = [];
    const losses = {
      silent_losses: readLossCounters(body.silent_losses),
      questions_by_cause: readLossCounters(body.questions_by_cause),
    };
    for (const [field, message] of LOSS_COUNTER_LOGS) {
      const reading = losses[field];
      if (reading.kind === 'malformed') malformedCounterFields.push(field);
      if (reading.kind === 'counted' && Object.keys(reading.newSinceReport).length > 0) {
        logger.warn(message, {
          agent_id: agent.agentId,
          organization_id: agent.organizationId,
          [field]: reading.newSinceReport,
        });
      }
    }
    const parked = readParkedResults(body.parked_results);
    if (parked.kind === 'malformed') malformedCounterFields.push('parked_results');
    if (parked.kind === 'counted' && Object.keys(parked.parked).length > 0) {
      logger.warn('agent camera results parked', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        parked_results: parked.parked,
      });
    }
    // Frames arriving while nothing reads them is how a camera goes quiet with
    // every light green. Older Helpers omit the flag and log nothing.
    const watchingCameraCount = new Set(body.active_camera_ids ?? []).size;
    if (body.recognition_ready === false && watchingCameraCount > 0) {
      logger.warn('agent camera recognition not ready', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        watching_camera_count: watchingCameraCount,
        ...(body.recognition_fault ? { recognition_fault: body.recognition_fault } : {}),
      });
    }
    // What the camera hub reads to stop calling a camera watching when its Helper
    // says it is not reading. Diagnostics, so a failed write never fails liveness.
    // The final offline report records it too: what the Helper held when it stopped.
    const healthError = await recordAgentHealth(
      sb,
      buildAgentHealthRow({
        agentId: agent.agentId,
        organizationId: agent.organizationId,
        reportedAt: heartbeatAt,
        recognitionReady: body.recognition_ready,
        recognitionFault: body.recognition_fault,
        parked,
      }),
    );
    if (healthError) {
      logger.warn('agent health not recorded', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        error: healthError.message,
      });
    }
    const stopReason = readStopReason(body.stop_reason);
    const reportTelemetryError = async (error: unknown) => {
      const code =
        error &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^[A-Za-z0-9_]{1,32}$/.test(error.code)
          ? error.code
          : 'unknown';
      // Reuse the distributed limit and its bounded local outage fallback.
      // Failure to check a diagnostic limit must never fail the heartbeat.
      const canAlert = await checkRateLimit(
        rateLimiters.agentTelemetryAlert,
        `${agent.agentId}:${code}`,
      ).then(
        (limited) => limited === null,
        () => false,
      );
      const log = canAlert ? logger.alert : logger.warn;
      log('agent health telemetry not recorded', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        code,
      });
    };
    if (offline) {
      // Keep this separate from the required status update: absent telemetry
      // columns during rollout must not prevent a Helper from going offline.
      try {
        const { error: stopError } = await sb
          .from('agents')
          .update({
            last_stopped_at: heartbeatAt,
            last_stop_reason: stopReason,
          })
          .eq('id', agent.agentId)
          .eq('organization_id', agent.organizationId)
          .eq('status', 'offline');
        if (stopError) await reportTelemetryError(stopError);
      } catch (error) {
        await reportTelemetryError(error);
      }
    }
    const cameraCounters = readCameraCounters(body.camera_counters);
    try {
      if (cameraCounters.kind === 'malformed') malformedCounterFields.push('camera_counters');
      if (malformedCounterFields.length > 0) {
        logger.warn('agent loss counters malformed', {
          agent_id: agent.agentId,
          organization_id: agent.organizationId,
          fields: malformedCounterFields,
        });
      }
      const { counters, dropped } = clampCounterMap(
        agentCountersFromHeartbeat({
          silentLosses: losses.silent_losses,
          questions: losses.questions_by_cause,
          droppedSinceReport: body.dropped_results_since_report,
          queuedResults: readQueuedResults(body.queued_results),
          recognitionReady: body.recognition_ready,
        }),
      );
      if (dropped > 0)
        logger.warn('agent health counters trimmed', {
          agent_id: agent.agentId,
          organization_id: agent.organizationId,
          dropped,
        });
      const lifecycle = buildLifecycle({
        offline,
        stopReason,
        runId: readRunId(body.run_id),
        previousExit: readPreviousExit(body.previous_exit),
        agentVersion: body.agent_version,
      });
      const { error: telemetryError } = await sb.rpc('record_agent_health', {
        p_agent_id: agent.agentId,
        p_organization_id: agent.organizationId,
        p_agent_counters: counters,
        p_camera_counters: cameraCounters.kind === 'counted' ? cameraCounters.byCamera : null,
        p_lifecycle: lifecycle,
      });
      if (telemetryError) await reportTelemetryError(telemetryError);
    } catch (error) {
      await reportTelemetryError(error);
    }
    if (cameraCounters.kind === 'counted') {
      const events = placementEvents(cameraCounters.byCamera);
      const cameraIds = placementCameraIds(events);
      // Rare events, logged after the response so they never slow a heartbeat.
      if (cameraIds.length > 0) {
        const owner = { agentId: agent.agentId, organizationId: agent.organizationId };
        after(() => logPlacementEvents(sb, owner, events, cameraIds));
      }
    }
    if (offline) {
      logger.info('agent stopped', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        reason: stopReason,
      });
    }
    // A Helper refused by /models backs off for up to 15 minutes. Once this
    // workspace can be read, its next heartbeat asks it to check now.
    let recheckRecognition = false;
    try {
      recheckRecognition = asksRecognitionRecheck({
        offline,
        recognitionReady: body.recognition_ready,
        organizationId: agent.organizationId,
        env: getEnv(),
      });
    } catch (error) {
      logger.warn('agent recognition recheck not decided', {
        agent_id: agent.agentId,
        organization_id: agent.organizationId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    return ok({
      heartbeat: 'recorded',
      ...(recheckRecognition ? { recheck_recognition: true } : {}),
    });
  } catch (e) {
    return fromError(e);
  }
}
