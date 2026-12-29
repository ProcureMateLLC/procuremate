import { after, type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { authenticateAgent, hashAgentToken } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { AgentCameraLookupError, loadOwnedAgentCamera } from '@/lib/agent/cameras';
import { loadCaptureContext } from '@/lib/agent/capture-context';
import { agentResultIngestSchema } from '@/lib/agent/schemas';
import { buildSemanticResult } from '@/lib/agent/semantic-result';
import { announceNewReviewCards, runResultGate } from '@/lib/agent/result-gate';
import { ok, fail, fromError, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { routeAgentResult } from '@/lib/agent/result-routing';
import type { Database, Json } from '@procuremate/shared-types/database.types';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';

export const dynamic = 'force-dynamic';
// The contract is a short statement of fact; 16 KiB is generous headroom for
// it and a hard ceiling far below anything an image could hide in.
const MAX_RESULT_JSON_BYTES = 16_384;

/**
 * Text camera results (PM-449). The helper reports facts on this route: which
 * camera, which room, which item, taken or added, how many, how confident — or
 * the known parts of an activity that still needs one human answer. This route
 * accepts text only; image clips sent for cloud identification travel on a
 * separate agent route, never inside a result.
 *
 * New results still go through the same confidence gate
 * (`apply_inference_result`). Automatic writes need the org's opt-in and a
 * valid capture room; semantic-v1 also needs an accepted
 * `vision.semantic_accepted_policy`. Counted readings additionally need either
 * autonomous mode (PM-497: a counted reading matched to a live room item) or
 * the accepted camera/room/revision binding, and before == on-hand. Other reviewable
 * readings wait in `needs_review`. Every text-v1 result is an unresolved review
 * question; legacy catalog matches are never verified or turned into confident
 * stock changes. Their old item, quantity and direction remain review hints.
 * Pre-0.2.0 helpers speak the retired crop-era shape and get a 422 here — their
 * image-era observations are junk from a deleted pipeline and are refused
 * rather than translated.
 *
 * An exact stored replay gets its receipt even if ownership or plan access
 * changed after capture. Pending replays still require plan access before
 * finishing the gate; new facts must also pass ownership and capture checks.
 */
export async function POST(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'results', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  // Key the limiter on the bare token's hash (same value the auth path hashes),
  // not the raw "Bearer <token>" header string.
  const rawToken = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const limited = await checkRateLimit(rateLimiters.webhook, hashAgentToken(rawToken));
  if (limited) return limited;
  try {
    const body = agentResultIngestSchema.parse(await readBoundedJson(req, MAX_RESULT_JSON_BYTES));
    const sb = createServiceRoleClient();
    // A durable queue can retry after the first delivery committed but its
    // response was lost. Resolve that exact tenant/agent/camera request before
    // checking today's ownership, plan or target revisions: a finished fact
    // needs only its receipt. Pending facts still need plan access to finish
    // gating; new facts pass ownership, plan and capture checks in that order.
    const { data: replay, error: replayError } = await sb
      .from('inference_results')
      .select('id, status')
      .eq('agent_request_id', body.agent_request_id)
      .eq('organization_id', agent.organizationId)
      .eq('agent_ref', agent.agentId)
      .eq('camera_id', body.camera_id)
      .maybeSingle();
    if (replayError) return failInternal(replayError);

    let cameraId = body.camera_id;
    if (!replay) {
      let contract: Awaited<ReturnType<typeof loadOwnedAgentCamera>>;
      try {
        contract = await loadOwnedAgentCamera(agent, body.camera_id);
      } catch (error) {
        if (error instanceof AgentCameraLookupError) {
          logger.error('agent result camera lookup failed', {
            code: 'camera_lookup_unavailable',
            camera_id: body.camera_id,
          });
          return fail(
            'Camera authorization is temporarily unavailable.',
            503,
            'camera_lookup_unavailable',
          );
        }
        throw error;
      }
      if (!contract.ok) return fail(contract.message, contract.status, contract.code);
      cameraId = contract.camera.cameraId;
    }
    if (!replay || replay.status === 'pending') {
      const access = await loadCameraPlanAccess(sb, agent.organizationId);
      if (!access.allowed) return fail(access.message, 403, 'plan_required');
    }

    let resultId: string;
    let statusBeforeGate: string;
    if (replay) {
      resultId = replay.id;
      statusBeforeGate = replay.status;
    } else {
      // The event is anchored to the room the helper was watching AT CAPTURE
      // (synced camera config), because a buffered event can arrive after the
      // camera moved. The room must be real, belong to this org, and still own
      // the camera, and the admin-selected area must be unchanged; stale
      // capture context is rejected rather than downgraded (shared with the
      // clip recognizer so both routes draw the same line).
      const context = await loadCaptureContext(sb, {
        organizationId: agent.organizationId,
        cameraId,
        roomId: body.room_id,
        configRevision: body.config_revision,
      });
      if (!context.ok) {
        if (context.status === 500) return failInternal(context.error);
        return fail(context.message, context.status, context.code);
      }
      const { monitoringBox } = context;

      let prepared: { summary: Record<string, unknown>; deltas: unknown[] };
      if ('contract' in body) {
        prepared = buildSemanticResult(body);
      } else {
        const hint = body.change
          ? {
              item_name: body.change.item_name,
              quantity: body.change.quantity,
              direction: body.change.direction,
            }
          : body.review;
        const summary = {
          event_type: 'unresolved_activity',
          contract: 'text-v1',
          subject: hint?.item_name ?? 'Unidentified grab',
          review: {
            item_name: hint?.item_name ?? null,
            quantity: hint?.quantity ?? 1,
            direction: hint?.direction ?? null,
            // Who wrote item_name, for the review card (never on the wire): a
            // Helper 0.3.23+ hint is a label the cloud reader read, never a room
            // item; a legacy `change` is a pre-0.3.0 matcher's.
            ...(hint ? { source: body.change ? 'matcher' : 'camera' } : {}),
          },
          display_text:
            body.note ?? 'Something changed on this shelf and the camera needs one quick answer.',
        };
        if (body.catalog_version !== undefined) {
          logger.warn('agent result named a retired product catalog; kept as a review question', {
            organization_id: agent.organizationId,
            camera_id: cameraId,
          });
        }
        // The zero sentinel keeps this a review question, never an empty event
        // that the database gate could approve without a person.
        prepared = routeAgentResult(summary, []);
      }

      const insertPayload = {
        camera_id: cameraId,
        organization_id: agent.organizationId,
        agent_ref: agent.agentId,
        captured_at: body.captured_at,
        workflow_id: null,
        detections: [] as unknown as Json,
        summary: prepared.summary as Json,
        deltas: prepared.deltas as Json,
        thumbnail_url: null,
        thumbnail_path: null,
        agent_request_id: body.agent_request_id,
        source_room_id: body.room_id,
        // PM-475: how many before/after pairs the helper stored ON the facility
        // machine for this event. A count only — the review pictures are kept
        // by the helper today, so review surfaces use it to offer the helper's
        // local evidence page.
        local_evidence_pairs: body.evidence?.pairs ?? 0,
        monitoring_config_revision: body.config_revision,
        source_monitoring_box: monitoringBox as unknown as Json,
        catalog_version: null,
        catalog_model: null,
        catalog_policy_id: null,
      } as unknown as Database['public']['Tables']['inference_results']['Insert'];

      const { data: inserted, error: insErr } = await sb
        .from('inference_results')
        .insert(insertPayload)
        .select('id, status')
        .single();

      if (insErr) {
        // 23505 on agent_request_id = the agent re-delivered a buffered result
        // (at-least-once). The row already exists — don't create a second one
        // (which would double-apply inventory). Re-run the gate on the EXISTING
        // row instead; apply_inference_result is idempotent, so this is a no-op if
        // the first delivery already gated it, or completes gating if it didn't.
        if (insErr.code === '23505') {
          const { data: existing, error: existingError } = await sb
            .from('inference_results')
            .select('id, status')
            .eq('agent_request_id', body.agent_request_id)
            .eq('organization_id', agent.organizationId)
            .eq('agent_ref', agent.agentId)
            .eq('camera_id', cameraId)
            .maybeSingle();
          if (existingError) return failInternal(existingError);
          if (!existing) {
            return fail(
              'Request ID is already used by another result',
              409,
              'idempotency_conflict',
            );
          }
          resultId = existing.id;
          statusBeforeGate = existing.status;
        } else {
          return failInternal(insErr);
        }
      } else if (!inserted) {
        return fail('insert failed', 500);
      } else {
        resultId = inserted.id;
        statusBeforeGate = inserted.status;
      }
    }

    const gated = await runResultGate(sb, resultId);
    if (!gated.ok) return failInternal(gated.error);

    // Best-effort iOS push. The confidence gate (apply_inference_result) writes
    // the row's final status: 'needs_review' when any delta fell to the review
    // queue, 'approved' when every delta auto-applied (or there were none). Only
    // when the gate actually transitions pending -> needs_review do we push the
    // org's iOS devices the current open-review count. This includes recovery
    // after an earlier gate failure, without re-notifying already-gated delivery.
    // A push must never fail or delay the ingest response, so the whole block is
    // swallowed + logged.
    if (statusBeforeGate === 'pending' && gated.status === 'needs_review') {
      await announceNewReviewCards(
        sb,
        { organizationId: agent.organizationId, resultIds: [resultId] },
        (task) => after(task),
      );
    }

    if ('contract' in body) {
      if (gated.status === null)
        return fail('Result receipt is temporarily unavailable', 503, 'receipt_unavailable');
      const summary = gated.summary;
      const receipt =
        summary && typeof summary === 'object' && !Array.isArray(summary)
          ? (summary.receipt ?? null)
          : null;
      return ok({
        result_id: resultId,
        applied: gated.status === 'approved',
        status: gated.status,
        receipt,
      });
    }
    // A text result is a question: it waits for a person. Say what the gate did
    // rather than claim it applied (the Helper reads neither field).
    return ok({ result_id: resultId, applied: gated.status === 'approved', status: gated.status });
  } catch (e) {
    return fromError(e);
  }
}
