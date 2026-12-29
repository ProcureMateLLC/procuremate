import { createHash } from 'node:crypto';
import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { authenticateAgent, hashAgentToken } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { AgentCameraLookupError, loadOwnedActiveAgentCamera } from '@/lib/agent/cameras';
import { loadCaptureContext } from '@/lib/agent/capture-context';
import {
  ROOM_HAS_MULTIPLE_CAMERAS_CODE,
  ROOM_HAS_MULTIPLE_CAMERAS_MESSAGE,
} from '@/lib/cameras/room-camera-guard';
import { getIdempotent, putIdempotent } from '@/lib/api/idempotency';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { PayloadTooLargeError, readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getEnv } from '@/lib/env';
import { isClipEgressAuthorized } from '@/lib/camera/clip-egress';
import { logger } from '@/lib/logger';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { AI_CREDIT_EXHAUSTED_CODE } from '@/lib/ai-credit/exhausted';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { recordAiUsage } from '@/lib/ai-credit/record';
import {
  completeStructured,
  GeminiError,
  GeminiNotConfiguredError,
  GeminiRefusedError,
  GeminiUnusableReplyError,
  type GeminiStructuredReply,
} from '@/lib/gemini/client';
import {
  ClipReadingMalformedError,
  clipModelId,
  clipPolicyId,
  clipReadingRequest,
  clipRecognizeRequestSchema,
  cloudRecognitionReady,
  parseClipReading,
  type ClipRecognizeRequest,
} from '@/lib/vision/clip-recognition';
import {
  ROOM_CATALOG_CONTRACT,
  ROOM_CATALOG_HEADER,
  type RoomProductCatalog,
} from '@/lib/vision/room-product-catalog';
import { loadRoomProductCatalog } from '@/lib/vision/room-product-catalog-load';
import { STOCK_QUANTITY_CONTRACT } from '@/lib/vision/clip-quantity';
import { measureClipQuality, type ClipQualityLog } from '@/lib/vision/clip-quality-measure';
import {
  buildClipReadRecord,
  type ClipReadExit,
  type ClipReadFacts,
} from '@/lib/vision/clip-read-record';
import { scheduleClipReadRecord } from '@/lib/vision/clip-read-record-write';
import {
  CATALOG_SELECTION_RULE,
  COUNTED_CATALOG_SELECTION_RULE,
  catalogClipPolicyId,
  catalogClipReadingRequest,
  parseCatalogClipReading,
} from '@/lib/vision/room-product-recognition';

export const dynamic = 'force-dynamic';
// Upload plus a model read of up to 90 s (clipReadingRequest), with headroom.
export const maxDuration = 120;
// 48 frames at the helper's 400 KB cap would be far larger, but the helper
// keeps its encoded clip under 3 MiB; this is the platform's request ceiling.
const MAX_CLIP_JSON_BYTES = 4 * 1024 * 1024;

/** The whole answer. The helper parses it with a strict schema; add nothing. */
interface ClipAnswer {
  movements: ReturnType<typeof parseClipReading>['movements'];
  model_id: string;
  policy_id: string;
}

/**
 * A clip refused before any frame reached the model. The Helper turns every
 * one of these into a "could not identify" question, so this line is the only
 * place that says why camera readings stopped for an org (a rejected or
 * outdated helper, the limiter, a body it could not read, no credit, no plan,
 * a paused or moved camera, recognition switched off). Every such exit writes
 * exactly this one line; the org is null only before the helper is known.
 *
 * `detail` carries diagnosis that is neither a credential nor anything the
 * helper sent: whether a bearer header was present, which fields broke the
 * contract.
 */
function refusedBeforeReading(
  response: Response,
  organizationId: string | null,
  cameraId: string | null,
  code: string,
  detail?: Record<string, unknown>,
): Response {
  logger.warn('camera clip refused before reading', {
    subsystem: 'web:vision',
    organization_id: organizationId,
    camera_id: cameraId,
    code,
    ...detail,
  });
  return response;
}

type ClipRequestRead =
  | { ok: true; body: ClipRecognizeRequest }
  | {
      ok: false;
      response: Response;
      code: string;
      cameraId: string | null;
      detail?: Record<string, unknown>;
    };

/** Zod issue paths and codes only: schema field names and frame positions, no values. */
const MAX_LOGGED_ISSUES = 5;

/**
 * Read and check the clip, answering exactly what `fromError` would (the
 * helper's contract) but saying so in the refusal line instead of the generic
 * `api …` ones, which name neither the org nor the camera.
 */
async function readClipRequest(req: NextRequest): Promise<ClipRequestRead> {
  let raw: unknown;
  try {
    raw = await readBoundedJson(req, MAX_CLIP_JSON_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return {
        ok: false,
        response: fail('Request body exceeds the upload limit', 413, 'payload_too_large'),
        code: 'payload_too_large',
        cameraId: null,
      };
    }
    if (error instanceof SyntaxError) {
      return {
        ok: false,
        response: fail('Malformed request body', 400, 'bad_json'),
        code: 'bad_json',
        cameraId: null,
      };
    }
    throw error;
  }
  const parsed = clipRecognizeRequestSchema.safeParse(raw);
  if (parsed.success) return { ok: true, body: parsed.data };
  // The camera is named only when the clip's own field passes as one.
  const claimed = (raw as { camera_id?: unknown } | null)?.camera_id;
  return {
    ok: false,
    response: fail('Validation failed', 422, 'validation_error'),
    code: 'validation_error',
    cameraId: typeof claimed === 'string' && isUuid(claimed) ? claimed : null,
    detail: {
      issues: parsed.error.issues.slice(0, MAX_LOGGED_ISSUES).map((issue) => ({
        path: issue.path.map(String).join('.'),
        code: issue.code,
      })),
    },
  };
}

function recognitionNotConfigured(organizationId: string, cameraId: string | null): Response {
  return refusedBeforeReading(
    fail('Cloud camera recognition is not configured.', 503, 'recognition_not_configured'),
    organizationId,
    cameraId,
    'recognition_not_configured',
  );
}

/**
 * POST /api/agent/recognize — identify what moved in one reach clip.
 *
 * Team decision 2026-09-24: the helper may send short image clips of a detected
 * shelf action to ProcureMate's cloud for identification. This route is a
 * recognizer, not an ingest: it answers with the movements the model read plus
 * the model/policy identities, and the helper turns those into an ordinary
 * `semantic-v1` result on `/api/agent/results`, so the durable buffer, the
 * idempotency key, the capture-time room anchor and the SQL gate stay the one
 * path every camera fact takes. Nothing here writes to inventory or stores a
 * frame; the clip lives for the length of the request.
 *
 * Gates, in order: agent auth, the fail-closed AI limiter, the cloud
 * recognition configuration, camera ownership (and that the camera is active
 * with clip consent recorded, since this route sends its frames off site), the
 * camera's plan, and the same capture-context proof `/api/agent/results`
 * demands (the room still owns the camera and the admin-selected area is
 * unchanged), so a clip from a moved camera is refused before a single frame
 * reaches the model. Then the org must have AI credit left. Each expected
 * refusal up to here writes one `camera clip refused before reading` line with
 * its `code`; a lookup or database fault answers 5xx and is logged as an error
 * instead (a 413 from middleware never reaches this route; it logs there).
 *
 * The answer is exactly `{ movements, model_id, policy_id }`: the helper parses
 * it strictly, so an extra key turns every reading into "could not identify"
 * (it did, from #839 until this was fixed). `clip-recognition-reply.json` is
 * the one example both sides test against.
 *
 * A retried request (same `agent_request_id`, response lost) is answered from
 * a short cache rather than read and billed again.
 *
 * While the model reads, the route measures up to 12 of the clip's frames,
 * evenly spaced (brightness, contrast and sharpness percentiles,
 * `lib/vision/clip-quality.ts`), for the `camera clip read` line and the
 * unusable, malformed and salvaged lines, so an empty reading can be told from
 * a dark or blurry clip without anyone looking at it. Numbers only, inside
 * their own short budget, and never in the answer.
 *
 * Every read that reached the model (read, unusable, malformed, unavailable or
 * refused) leaves one numbers-only `camera_clip_reads` row
 * (`lib/vision/clip-read-record.ts`), written with `after()` once the answer
 * has gone, so it never delays or changes it. A refusal before reading leaves
 * none and keeps its one log line.
 *
 * The Helper sends a clip again on a 5xx (three sends in all) and never on a
 * 4xx other than 408/425/429, and it reads 401/403 as its own link being
 * rejected. So the status of a failed read is chosen by whether sending the
 * same clip again could help:
 * - 422 `reading_malformed`: the model answered outside the reading contract,
 *   in a way that leaves nothing to keep. A reply whose only faults lie in
 *   movements that still say when and which way is answered 200 instead: its
 *   valid movements as they are, each broken one as that moment with no product
 *   (and no catalog choice), which the Helper asks a person about. One
 *   `camera clip reading salvaged` line counts those.
 * - 422 `reading_unusable`: Google answered 200, and billed it, but the reply
 *   stopped early, carried no single text answer, ran past the size limit or
 *   arrived after the deadline. Metered like any answer.
 * - 424 `recognizer_refused`: Google refused the request (400/401/402/403/404:
 *   a bad request, a bad key, the spend cap, a retired model). Every org's
 *   reads fail the same way until someone fixes it, so it raises an alert.
 * - 502 `recognizer_unavailable`: no answer, or a transient one (429, 5xx, a
 *   network fault, the deadline before a reply). Worth another send.
 */
export async function POST(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) {
      return refusedBeforeReading(updateRequired, null, null, 'helper_update_required');
    }
    logger.error('agent authentication lookup failed', { route: 'recognize', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  const authorization = req.headers.get('authorization') ?? '';
  if (!agent) {
    // Whether a token came at all, never the token: no header is a helper that
    // lost its link, a refused one is a revoked or unpaired helper.
    return refusedBeforeReading(
      fail('Unauthorized', 401, 'unauthorized'),
      null,
      null,
      'unauthorized',
      {
        bearer_present: /^Bearer\s+\S/i.test(authorization),
      },
    );
  }
  const rawToken = authorization.replace(/^Bearer\s+/i, '').trim();
  // The AI limiter, not the webhook one: every call here spends money on a model.
  const limited = await checkRateLimit(rateLimiters.ai, hashAgentToken(rawToken));
  if (limited) {
    // checkRateLimit answers 503 only when the limiter itself is down (fail-closed).
    const refusal = limited.status === 503 ? 'rate_limit_unavailable' : 'rate_limited';
    return refusedBeforeReading(limited, agent.organizationId, null, refusal);
  }

  const env = getEnv();
  // Before the body is read, so the camera is not known yet.
  if (!cloudRecognitionReady(env)) return recognitionNotConfigured(agent.organizationId, null);
  if (!isClipEgressAuthorized(agent.organizationId, env)) {
    return refusedBeforeReading(
      fail(
        'Camera clip reading is not switched on for this workspace yet.',
        503,
        'recognition_not_configured',
      ),
      agent.organizationId,
      null,
      'clip_egress_not_authorized',
    );
  }
  const requestedContract = req.headers.get(ROOM_CATALOG_HEADER);
  if (
    requestedContract !== null &&
    requestedContract !== ROOM_CATALOG_CONTRACT &&
    requestedContract !== STOCK_QUANTITY_CONTRACT
  ) {
    return refusedBeforeReading(
      fail(
        'The clip recognition contract is unsupported.',
        422,
        'unsupported_recognition_contract',
      ),
      agent.organizationId,
      null,
      'unsupported_recognition_contract',
    );
  }
  const quantityOptions = { quantityEvidence: requestedContract === STOCK_QUANTITY_CONTRACT };
  // Outside the try so the catch can say which camera a failed reading came from,
  // and how its frames looked.
  let cameraId: string | undefined;
  let quality: Promise<ClipQualityLog> | undefined;
  let providerMs: number | undefined;
  // One numbers-only camera_clip_reads row per read that reached the model,
  // written after the answer has gone; a refusal before reading leaves none.
  const clipRead: ClipReadFacts = {
    organizationId: agent.organizationId,
    contract: requestedContract,
  };
  const recordRead = (exit: ClipReadExit) =>
    scheduleClipReadRecord(buildClipReadRecord({ ...clipRead, providerMs }, exit));
  try {
    const read = await readClipRequest(req);
    if (!read.ok) {
      return refusedBeforeReading(
        read.response,
        agent.organizationId,
        read.cameraId,
        read.code,
        read.detail,
      );
    }
    const body = read.body;
    cameraId = body.camera_id;
    // The request schema requires at least two frames, in increasing time order.
    const clipSpanMs = (body.frames.at(-1)!.t - body.frames[0]!.t) * 1000;
    const maxFrameGapMs = Math.max(
      ...body.frames.slice(1).map((frame, index) => (frame.t - body.frames[index]!.t) * 1000),
    );
    clipRead.cameraId = body.camera_id;
    clipRead.capturedAt = body.captured_at;
    clipRead.frames = body.frames.length;
    clipRead.clipSpanMs = clipSpanMs;
    clipRead.maxFrameGapMs = maxFrameGapMs;
    let contract: Awaited<ReturnType<typeof loadOwnedActiveAgentCamera>>;
    try {
      contract = await loadOwnedActiveAgentCamera(agent, body.camera_id);
    } catch (error) {
      if (error instanceof AgentCameraLookupError) {
        logger.error('agent recognize camera lookup failed', {
          code: 'camera_lookup_unavailable',
          organization_id: agent.organizationId,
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
    // Not found, paused, or no clip consent recorded.
    if (!contract.ok) {
      return refusedBeforeReading(
        fail(contract.message, contract.status, contract.code),
        agent.organizationId,
        body.camera_id,
        contract.code,
      );
    }

    const sb = createServiceRoleClient();
    const access = await loadCameraPlanAccess(sb, agent.organizationId);
    if (!access.allowed) {
      return refusedBeforeReading(
        fail(access.message, 403, 'plan_required'),
        agent.organizationId,
        body.camera_id,
        'plan_required',
      );
    }
    const context = await loadCaptureContext(sb, {
      organizationId: agent.organizationId,
      cameraId: contract.camera.cameraId,
      roomId: body.room_id,
      configRevision: body.config_revision,
    });
    if (!context.ok) {
      if (context.status === 500) return failInternal(context.error);
      return refusedBeforeReading(
        fail(context.message, context.status, context.code),
        agent.organizationId,
        body.camera_id,
        context.code,
      );
    }
    // A second camera in the room parks every reading there as dismiss-only
    // (multiple_camera_coverage), so reading the clip would bill for nothing.
    // Refused before the catalog, credit and Gemini. Per camera, not per
    // workspace: the Helper files the reach as a question and keeps reading.
    if (context.networkCameraCount > 1) {
      return refusedBeforeReading(
        fail(ROOM_HAS_MULTIPLE_CAMERAS_MESSAGE, 409, ROOM_HAS_MULTIPLE_CAMERAS_CODE),
        agent.organizationId,
        body.camera_id,
        ROOM_HAS_MULTIPLE_CAMERAS_CODE,
      );
    }

    let catalog: RoomProductCatalog | undefined;
    if (requestedContract === ROOM_CATALOG_CONTRACT || quantityOptions.quantityEvidence) {
      try {
        catalog = await loadRoomProductCatalog(sb, agent.organizationId, body.room_id);
      } catch (error) {
        logger.error('camera room catalog unavailable', {
          subsystem: 'web:vision',
          organization_id: agent.organizationId,
          camera_id: body.camera_id,
          error,
        });
        return fail(
          'The room product list is temporarily unavailable.',
          503,
          'room_catalog_unavailable',
        );
      }
    }
    clipRead.catalogItems = catalog?.items.length;
    clipRead.catalogTruncated = catalog?.truncated;
    const model = env.CAMERA_RECOGNITION_MODEL;
    // New Helpers explicitly negotiate the added per-movement field. Keep old
    // replies unchanged and never replay a different room, list or clip as a match.
    const cacheKey = catalog
      ? `recognize:${requestedContract}:${createHash('sha256')
          .update(
            JSON.stringify({
              agent: agent.agentId,
              body,
              policy: catalogClipPolicyId(
                model,
                body.sampling,
                catalog,
                undefined,
                quantityOptions,
              ),
              ...(quantityOptions.quantityEvidence ? { catalog: catalog.snapshot_id } : {}),
            }),
          )
          .digest('hex')}`
      : `recognize:${body.agent_request_id}`;
    const cached = await getIdempotent<ClipAnswer>(agent.organizationId, cacheKey).catch(
      () => null,
    );
    if (cached) return ok(cached);
    const noCredit = await assertAiCredit(agent.organizationId, sb);
    if (noCredit) {
      return refusedBeforeReading(
        noCredit,
        agent.organizationId,
        body.camera_id,
        AI_CREDIT_EXHAUSTED_CODE,
      );
    }

    // Bill every answered call, before judging it: a reply that stopped early,
    // ran long, was cut off after Google answered or broke the reading contract
    // still cost the tokens. Thinking tokens are billed inside the output count
    // (X-5, decided 2026-10-19; no earlier read is rebilled) and still logged
    // separately as `thinking_tokens`.
    // recordAiUsage never throws; a missing usage block becomes a NULL cost and
    // an ERROR line there, never a silent $0.
    const meter = (billed: Pick<GeminiStructuredReply, 'model' | 'usage' | 'thinkingTokens'>) =>
      recordAiUsage({
        orgId: agent.organizationId,
        sb,
        model: billed.model,
        kind: 'vision',
        provider: 'gemini',
        usage: billed.usage,
        logExtra: {
          route: 'recognize',
          frames: body.frames.length,
          camera_id: body.camera_id,
          thinking_tokens: billed.thinkingTokens,
        },
      });
    let reply: GeminiStructuredReply;
    const request = catalog
      ? catalogClipReadingRequest(model, body.frames, catalog, quantityOptions)
      : clipReadingRequest(model, body.frames);
    const readStarted = Date.now();
    clipRead.model = model;
    clipRead.reasoningEffort = request.generation.reasoning_effort;
    clipRead.maxTokens = request.generation.max_tokens;
    clipRead.readStartedAt = readStarted;
    const pendingReply = completeStructured(request).finally(() => {
      providerMs = Date.now() - readStarted;
    });
    // Numbers about the frames for the lines below, measured while the model
    // reads. Logging only: never sent, never in the answer, never in a policy id.
    // It never rejects, and gives up within its own short budget.
    const clipQuality = measureClipQuality(body.frames);
    quality = clipQuality;
    try {
      reply = await pendingReply;
    } catch (error) {
      if (!(error instanceof GeminiUnusableReplyError)) throw error;
      clipRead.billed = error;
      await meter(error);
      clipRead.quality = await clipQuality;
      logger.warn('camera clip reading unusable', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: body.camera_id,
        reason: error.reason,
        message: error.message,
        finish_reason: error.finishReason,
        provider_ms: providerMs,
        attempts: error.attempts,
        prompt_tokens: error.promptTokens,
        completion_tokens: error.completionTokens,
        reasoning_effort: request.generation.reasoning_effort,
        max_tokens: request.generation.max_tokens,
        model: error.model,
        usage_reported: error.usage !== undefined,
        thinking_tokens: error.thinkingTokens,
        ...clipRead.quality,
      });
      recordRead({ outcome: 'unusable', reason: error.reason, finishReason: error.finishReason });
      // 422, not 5xx: another send of this clip is another billed read.
      return fail('The recognizer gave no usable reading for this clip.', 422, 'reading_unusable');
    }
    clipRead.billed = reply;
    await meter(reply);
    const catalogReading = catalog
      ? parseCatalogClipReading(reply.text, catalog, quantityOptions)
      : null;
    const reading = catalogReading ?? parseClipReading(reply.text);
    // The identities bind the model that actually answered, so a provider
    // re-pointing the alias yields a new policy rather than passing silently.
    const served = reply.model.trim() || model;
    const frameNumbers = await clipQuality;
    clipRead.quality = frameNumbers;
    const movementsWithProduct = reading.movements.filter(
      (movement) => movement.product !== null,
    ).length;
    logger.info('camera clip read', {
      subsystem: 'web:vision',
      organization_id: agent.organizationId,
      camera_id: body.camera_id,
      frames: body.frames.length,
      captured_at: body.captured_at,
      reach_entry_s: body.reach.entry_s,
      reach_exit_s: body.reach.exit_s,
      frame_times_s: body.frames.map((frame) => frame.t),
      movements: reading.movements.length,
      model: reply.model,
      usage_reported: reply.usage !== undefined,
      thinking_tokens: reply.thinkingTokens,
      provider_ms: providerMs,
      attempts: reply.attempts,
      prompt_tokens: reply.promptTokens,
      completion_tokens: reply.completionTokens,
      reasoning_effort: request.generation.reasoning_effort,
      max_tokens: request.generation.max_tokens,
      contract: requestedContract ?? 'none',
      catalog_items: catalog?.items.length,
      catalog_truncated: catalog?.truncated,
      movements_with_product: movementsWithProduct,
      movements_quantity_unchecked: catalogReading?.quantityUnchecked ?? 0,
      clip_span_ms: clipSpanMs,
      max_frame_gap_ms: maxFrameGapMs,
      ...frameNumbers,
    });
    if (reading.salvaged.length > 0) {
      // Once answered, a kept question looks exactly like a movement the model
      // itself could not read; this line is the only place a broken one is
      // counted. Positions and field paths only, never what the model wrote.
      logger.warn('camera clip reading salvaged', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: body.camera_id,
        movement_count: reading.movements.length,
        salvaged_movement_indices: reading.salvaged.map(({ index }) => index),
        reasons: reading.salvaged.map(({ reason }) => reason),
        ...frameNumbers,
      });
    }
    if (catalogReading && catalogReading.demoted > 0) {
      // Once stored, a choice the route turned to uncertain looks exactly like
      // the model's own uncertainty; this line is the only place it is counted.
      logger.warn('camera catalog choice demoted', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: body.camera_id,
        rule: quantityOptions.quantityEvidence
          ? COUNTED_CATALOG_SELECTION_RULE
          : CATALOG_SELECTION_RULE,
        demoted: catalogReading.demoted,
        movements: catalogReading.movements.length,
      });
    }
    const answer: ClipAnswer = {
      movements: reading.movements,
      model_id: clipModelId(served),
      policy_id: catalog
        ? catalogClipPolicyId(served, body.sampling, catalog, undefined, quantityOptions)
        : clipPolicyId(served, body.sampling, true),
    };
    await putIdempotent(agent.organizationId, cacheKey, answer).catch((error: unknown) => {
      logger.warn('camera clip reading not cached', { subsystem: 'web:vision', error });
    });
    recordRead({
      outcome: 'read',
      movements: reading.movements.length,
      movementsWithProduct,
      movementsQuantityUnchecked: catalogReading?.quantityUnchecked ?? 0,
      movementsSalvaged: reading.salvaged.length,
      choicesDemoted: catalogReading?.demoted ?? 0,
    });
    return ok(answer);
  } catch (error) {
    if (error instanceof GeminiNotConfiguredError) {
      return recognitionNotConfigured(agent.organizationId, cameraId ?? null);
    }
    if (error instanceof GeminiRefusedError) {
      // An alert, not a warn: a refused key, spend cap or retired model stops
      // recognition for every org at once, and the Helper keeps reporting ready.
      logger.alert('camera clip recognizer refused', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: cameraId,
        provider_status: error.status,
        message: error.message,
      });
      recordRead({ outcome: 'refused' });
      return fail('The recognizer refused this request.', 424, 'recognizer_refused');
    }
    if (error instanceof GeminiError) {
      logger.warn('camera clip recognition failed', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: cameraId,
        status: error.status,
        message: error.message,
        provider_ms: providerMs,
      });
      recordRead({ outcome: 'unavailable' });
      return fail('The recognizer could not read this clip.', 502, 'recognizer_unavailable');
    }
    if (error instanceof ClipReadingMalformedError) {
      clipRead.quality = quality ? await quality : undefined;
      logger.warn('camera clip reading malformed', {
        subsystem: 'web:vision',
        organization_id: agent.organizationId,
        camera_id: cameraId,
        message: error.message,
        // Counts and positions only: whether a good movement sat beside the bad one.
        provider_ms: providerMs,
        movement_count: error.details.movement_count,
        invalid_movement_indices: error.details.invalid_movement_indices,
        ...clipRead.quality,
      });
      recordRead({ outcome: 'malformed' });
      // 422, not 5xx: the helper retries a 5xx, and every retry is another
      // billed read of a clip the model already answered badly.
      return fail('The recognizer answered outside its contract.', 422, 'reading_malformed');
    }
    return fromError(error);
  }
}
