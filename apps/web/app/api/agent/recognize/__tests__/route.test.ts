import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  authenticateAgentMock,
  checkRateLimitMock,
  getEnvMock,
  loadOwnedActiveAgentCameraMock,
  loadCaptureContextMock,
  loadCameraPlanAccessMock,
  completeStructuredMock,
  recordAiUsageMock,
  assertAiCreditMock,
  getIdempotentMock,
  putIdempotentMock,
  loadRoomProductCatalogMock,
  measureClipQualityMock,
  scheduleClipReadRecordMock,
} = vi.hoisted(() => ({
  scheduleClipReadRecordMock: vi.fn(),
  authenticateAgentMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  getEnvMock: vi.fn(),
  loadOwnedActiveAgentCameraMock: vi.fn(),
  loadCaptureContextMock: vi.fn(),
  loadCameraPlanAccessMock: vi.fn(),
  completeStructuredMock: vi.fn(),
  recordAiUsageMock: vi.fn(),
  assertAiCreditMock: vi.fn(),
  getIdempotentMock: vi.fn(),
  putIdempotentMock: vi.fn(),
  loadRoomProductCatalogMock: vi.fn(),
  measureClipQualityMock: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({
  authenticateAgent: authenticateAgentMock,
  hashAgentToken: (token: string) => `hash:${token}`,
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: { name: 'ai' }, webhook: { name: 'webhook' } },
  checkRateLimit: checkRateLimitMock,
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), alert: vi.fn() },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: loadCameraPlanAccessMock }));
vi.mock('@/lib/agent/cameras', () => ({
  loadOwnedActiveAgentCamera: loadOwnedActiveAgentCameraMock,
  AgentCameraLookupError: class AgentCameraLookupError extends Error {},
}));
vi.mock('@/lib/agent/capture-context', () => ({ loadCaptureContext: loadCaptureContextMock }));
vi.mock('@/lib/vision/room-product-catalog-load', () => ({
  loadRoomProductCatalog: loadRoomProductCatalogMock,
}));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: recordAiUsageMock }));
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: assertAiCreditMock }));
vi.mock('@/lib/api/idempotency', () => ({
  getIdempotent: getIdempotentMock,
  putIdempotent: putIdempotentMock,
}));
// The real measurer, watched: the tests below see when and how often it runs.
vi.mock('@/lib/vision/clip-quality-measure', async () => {
  const actual = await vi.importActual<{ measureClipQuality: typeof measureClipQuality }>(
    '@/lib/vision/clip-quality-measure',
  );
  measureClipQualityMock.mockImplementation(actual.measureClipQuality);
  return { ...actual, measureClipQuality: measureClipQualityMock };
});
vi.mock('@/lib/gemini/client', async () => {
  const actual = await vi.importActual<object>('@/lib/gemini/client');
  return { ...actual, completeStructured: completeStructuredMock };
});
// The row builder is real; only the after-the-response write is watched.
vi.mock('@/lib/vision/clip-read-record-write', () => ({
  scheduleClipReadRecord: scheduleClipReadRecordMock,
}));

import { POST } from '../route';
import { AgentUpdateRequiredError } from '@/lib/agent/auth-errors';
import { AgentCameraLookupError } from '@/lib/agent/cameras';
import {
  GeminiError,
  GeminiNotConfiguredError,
  GeminiRefusedError,
  GeminiUnusableReplyError,
  type completeStructured,
  type GeminiStructuredRequest,
} from '@/lib/gemini/client';
import { logger } from '@/lib/logger';
import { clipModelId, clipPolicyId } from '@/lib/vision/clip-recognition';
import type { measureClipQuality } from '@/lib/vision/clip-quality-measure';
import type { ClipReadRecord } from '@/lib/vision/clip-read-record';
import { clipFrame, shelfScene, solid } from '@/lib/vision/__tests__/clip-quality-scenes';
import { ROOM_CATALOG_HEADER, type RoomProductCatalog } from '@/lib/vision/room-product-catalog';
import { catalogClipPolicyId } from '@/lib/vision/room-product-recognition';
import helperReply from '@/lib/vision/__fixtures__/clip-recognition-reply.json';
import countedHelperReply from '@/lib/vision/__fixtures__/clip-recognition-reply-counted.json';

const CAM_ID = '11111111-1111-4111-a111-111111111111';
const ROOM_ID = '22222222-2222-4222-a222-222222222222';
const FRAME = 'A'.repeat(64);
/** The image-quality fields for the default two-frame clip of FRAME, which is base64 but not a JPEG. */
const UNMEASURED = {
  quality_sampled_frames: 2,
  quality_frames: 0,
  quality_masked_frames: 0,
  quality_ms: expect.any(Number) as unknown,
  quality_error: 'decode_failed',
};
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const ITEM_ID = '33333333-3333-4333-a333-333333333333';
const CATALOG: RoomProductCatalog = {
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  room_id: ROOM_ID,
  truncated: false,
  items: [
    {
      inventory_item_id: ITEM_ID,
      canonical_item_id: null,
      display_name: 'Leader Alcohol 91% 16 oz',
      canonical_name: '',
      brand: 'Leader',
      unit_name: 'bottle',
    },
  ],
};
const PRODUCT = {
  name: 'Rubbing Alcohol',
  brand: 'Leader',
  variant: '91%',
  size: '',
  package_type: 'bottle',
  visible_text: 'LEADER Rubbing Alcohol 91%',
  identity_readable: true,
  quantity: 2,
};

function makeReq(body: Record<string, unknown> | string = clipBody()): NextRequest {
  return new Request('http://test/api/agent/recognize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-token' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
}

function clipBody(overrides: Record<string, unknown> = {}) {
  return {
    camera_id: CAM_ID,
    room_id: ROOM_ID,
    config_revision: 'monitoring-v1:x',
    agent_request_id: 'request-12345',
    captured_at: '2026-09-26T12:00:00Z',
    area: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
    sampling: SAMPLING,
    reach: { entry_s: 2, exit_s: 4 },
    frames: [
      { t: 0, jpeg_b64: FRAME },
      { t: 0.25, jpeg_b64: FRAME },
    ],
    ...overrides,
  };
}

async function code(response: Response): Promise<string> {
  const body = (await response.json()) as { error: { code: string } };
  return body.error.code;
}

/** Neither the helper's token nor anything from the clip it sent reaches a log line. */
function expectNothingSentLogged() {
  const logged = JSON.stringify(
    [logger.debug, logger.info, logger.warn, logger.error, logger.alert].map(
      (fn) => vi.mocked(fn).mock.calls,
    ),
  );
  expect(logged).not.toContain('agent-token');
  expect(logged).not.toContain(FRAME);
}

/**
 * Exactly one warn line names the org, the camera and why the clip never
 * reached the model. One, so a refusal that also falls through to the generic
 * `api …` lines in respond.ts would show up here as a second line.
 */
function expectRefusalLogged(refusal: string, cameraId: string | null = CAM_ID) {
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith('camera clip refused before reading', {
    subsystem: 'web:vision',
    organization_id: 'org-1',
    camera_id: cameraId,
    code: refusal,
  });
  expectNothingSentLogged();
}

beforeEach(() => {
  vi.clearAllMocks();
  authenticateAgentMock.mockResolvedValue({ agentId: 'ag-1', organizationId: 'org-1' });
  checkRateLimitMock.mockResolvedValue(null);
  getEnvMock.mockReturnValue({
    CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-1',
    CAMERA_RECOGNITION_MODEL: 'gemini-3.8-flash',
    GEMINI_API_KEY: 'AQ.test-key-1234567890',
    GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
    GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
  });
  loadOwnedActiveAgentCameraMock.mockResolvedValue({
    ok: true,
    camera: { cameraId: CAM_ID, organizationId: 'org-1', agentId: 'ag-1', roomId: ROOM_ID },
  });
  loadCaptureContextMock.mockResolvedValue({
    ok: true,
    room: { id: ROOM_ID },
    monitoringBox: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
  });
  loadCameraPlanAccessMock.mockResolvedValue({ allowed: true, capacity: 6, allocated: 1 });
  completeStructuredMock.mockResolvedValue({
    text: JSON.stringify({ movements: [{ seconds: 2.2, direction: 'removed', product: PRODUCT }] }),
    model: 'gemini-3.8-flash-001',
    usage: { input_tokens: 1200, output_tokens: 40 },
  });
  recordAiUsageMock.mockResolvedValue(undefined);
  assertAiCreditMock.mockResolvedValue(null);
  getIdempotentMock.mockResolvedValue(null);
  putIdempotentMock.mockResolvedValue(undefined);
  loadRoomProductCatalogMock.mockResolvedValue(CATALOG);
});

it('negotiates stock evidence and returns computed drink units through the authenticated route', async () => {
  const evidence = {
    kind: 'beverage_pack',
    packages_moved: 1,
    units_per_package: 6,
    label_text: '6 BOTTLES',
    before: 0,
    after: 6,
  };
  completeStructuredMock.mockResolvedValue({
    text: JSON.stringify({
      movements: [
        {
          seconds: 2,
          direction: 'added',
          product: {
            ...PRODUCT,
            name: 'WATER',
            brand: '',
            variant: '',
            quantity: 1,
            visible_text: 'WATER 6 BOTTLES',
          },
          selection: { status: 'not_on_list', inventory_item_id: null },
          quantity_evidence: evidence,
        },
      ],
    }),
    model: 'gemini-3.8-flash-001',
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const request = makeReq();
  request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
  const response = await POST(request);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data.movements[0].product.quantity).toBe(6);
  expect(body.data.movements[0].quantity_evidence).toEqual(evidence);
  expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
});

/** Keys at every level, so a field added or dropped on either side shows up. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, shape((value as Record<string, unknown>)[key])]),
    );
  }
  return value === null ? null : typeof value;
}

describe('POST /api/agent/recognize', () => {
  it('reads the clip and answers with the movements and gate identities', async () => {
    const response = await POST(makeReq());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data.movements).toEqual([{ seconds: 2.2, direction: 'removed', product: PRODUCT }]);
    // Bound to the model that answered, not the configured alias.
    expect(body.data.model_id).toBe(clipModelId('gemini-3.8-flash-001'));
    expect(body.data.policy_id).toBe(clipPolicyId('gemini-3.8-flash-001', SAMPLING, true));
    expect(Object.keys(body.data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
    // The model saw the prompt plus two timed frames.
    const request = completeStructuredMock.mock.calls[0]?.[0] as {
      content: unknown[];
      model: string;
    };
    expect(request.model).toBe('gemini-3.8-flash');
    expect(request.content).toHaveLength(5);
    expect(loadRoomProductCatalogMock).not.toHaveBeenCalled();
    // Billed to the org on the AI limiter, as the provider that answered.
    expect(checkRateLimitMock).toHaveBeenCalledWith({ name: 'ai' }, 'hash:agent-token');
    expect(recordAiUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        provider: 'gemini',
        kind: 'vision',
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1200, output_tokens: 40 },
      }),
    );
  });

  it('answers exactly the reply the helper parses (agent/tests/test_clip.py reads the same file)', async () => {
    completeStructuredMock.mockResolvedValue({
      text: JSON.stringify({ movements: helperReply.movements }),
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 1200, output_tokens: 40 },
    });
    const response = await POST(makeReq());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data.movements).toEqual(helperReply.movements);
    expect(shape(body.data)).toEqual(shape(helperReply));
  });

  it('answers the counted reply the helper parses (agent/tests/test_clip.py reads the same file)', async () => {
    completeStructuredMock.mockResolvedValue({
      text: JSON.stringify({
        movements: [
          {
            seconds: 2.2,
            direction: 'removed',
            product: { ...PRODUCT, quantity: 1 },
            selection: { status: 'matched', inventory_item_id: ITEM_ID },
            quantity_evidence: {
              kind: 'individual',
              packages_moved: 1,
              units_per_package: 1,
              label_text: '',
              before: 2,
              after: 1,
            },
          },
        ],
      }),
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 1200, output_tokens: 40 },
    });
    const request = makeReq();
    request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
    const response = await POST(request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data.movements).toEqual(countedHelperReply.movements);
    expect(shape(body.data)).toEqual(shape(countedHelperReply));
    expect(body.data).toEqual(countedHelperReply);
  });

  it('answers a retried request from the cache without reading or billing again', async () => {
    getIdempotentMock.mockResolvedValue(helperReply);
    const response = await POST(makeReq());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: unknown }).data).toEqual(helperReply);
    expect(getIdempotentMock).toHaveBeenCalledWith('org-1', 'recognize:request-12345');
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
  });

  it('caches a reading under the request id', async () => {
    await POST(makeReq());
    expect(putIdempotentMock).toHaveBeenCalledWith(
      'org-1',
      'recognize:request-12345',
      expect.objectContaining({ model_id: clipModelId('gemini-3.8-flash-001') }),
    );
  });

  it('refuses before the model when the org has no AI credit left', async () => {
    assertAiCreditMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
        status: 402,
      }),
    );
    const response = await POST(makeReq());
    expect(response.status).toBe(402);
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expectRefusalLogged('ai_credit_exhausted');
  });

  it('sends no frame to the model for a paused camera or one without current clip consent', async () => {
    loadOwnedActiveAgentCameraMock.mockResolvedValue({
      ok: false,
      status: 409,
      code: 'camera_inactive',
      message: 'Camera is not active',
    });
    const response = await POST(makeReq());
    expect(response.status).toBe(409);
    expect(await code(response)).toBe('camera_inactive');
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expectRefusalLogged('camera_inactive');
    expect(loadRoomProductCatalogMock).not.toHaveBeenCalled();
    expect(measureClipQualityMock).not.toHaveBeenCalled();
  });

  it.each([
    'GEMINI_API_KEY',
    'GEMINI_PRICE_INPUT_MICROS_PER_MTOK',
    'GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK',
  ])('answers 503 before any camera lookup or model call when %s is missing', async (key) => {
    getEnvMock.mockReturnValue({ ...getEnvMock(), [key]: undefined });

    const response = await POST(makeReq());

    expect(response.status).toBe(503);
    expect(await code(response)).toBe('recognition_not_configured');
    expect(loadOwnedActiveAgentCameraMock).not.toHaveBeenCalled();
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    // Refused before the body is read, so the camera is not known yet.
    expectRefusalLogged('recognition_not_configured', null);
  });

  it('refuses an unapproved workspace before reading or decoding its clip', async () => {
    const configured = getEnvMock();
    getEnvMock.mockReturnValue({ ...configured, CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: undefined });
    const req = makeReq('not-json');
    const response = await POST(req);
    expect(response.status).toBe(503);
    expect(await code(response)).toBe('recognition_not_configured');
    expect(req.bodyUsed).toBe(false);
    expect(loadOwnedActiveAgentCameraMock).not.toHaveBeenCalled();
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    expectRefusalLogged('clip_egress_not_authorized', null);
  });

  it.each([
    [0, 0],
    [0, 2_500_000],
    [300_000, 0],
  ])('refuses prices %s/%s before reading or buying a clip', async (input, output) => {
    getEnvMock.mockReturnValue({
      ...getEnvMock(),
      GEMINI_PRICE_INPUT_MICROS_PER_MTOK: input,
      GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: output,
    });
    const req = makeReq('not-json');
    const response = await POST(req);
    expect(response.status).toBe(503);
    expect(await code(response)).toBe('recognition_not_configured');
    expect(req.bodyUsed).toBe(false);
    expect(loadOwnedActiveAgentCameraMock).not.toHaveBeenCalled();
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    expectRefusalLogged('recognition_not_configured', null);
  });

  it('requires an authenticated helper', async () => {
    authenticateAgentMock.mockResolvedValue(null);
    expect((await POST(makeReq())).status).toBe(401);
  });

  it('refuses a clip whose capture context no longer matches before any model call', async () => {
    loadCaptureContextMock.mockResolvedValue({
      ok: false,
      status: 409,
      code: 'monitoring_config_changed',
      message: 'changed',
    });
    const response = await POST(makeReq());
    expect(response.status).toBe(409);
    expect(await code(response)).toBe('monitoring_config_changed');
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    expectRefusalLogged('monitoring_config_changed');
  });

  it('refuses a clip from a room with two network cameras before catalog, credit or model', async () => {
    // Every reading there parks as multiple_camera_coverage, so reading it bills for nothing.
    loadCaptureContextMock.mockResolvedValue({
      ok: true,
      room: { id: ROOM_ID },
      monitoringBox: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
      networkCameraCount: 2,
    });
    // Every current Helper asks for room-catalog-v2, the path that reads the room
    // catalog, so this request would load one if the refusal came after it.
    const request = makeReq();
    request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
    const response = await POST(request);
    expect(response.status).toBe(409);
    expect(await code(response)).toBe('room_has_multiple_cameras');
    expect(loadRoomProductCatalogMock).not.toHaveBeenCalled();
    expect(assertAiCreditMock).not.toHaveBeenCalled();
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    expectRefusalLogged('room_has_multiple_cameras');
  });

  it('reads a clip from a room that holds only this camera', async () => {
    loadCaptureContextMock.mockResolvedValue({
      ok: true,
      room: { id: ROOM_ID },
      monitoringBox: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
      networkCameraCount: 1,
    });
    expect((await POST(makeReq())).status).toBe(200);
    expect(completeStructuredMock).toHaveBeenCalledOnce();
  });

  it('refuses a camera the plan no longer covers', async () => {
    loadCameraPlanAccessMock.mockResolvedValue({ allowed: false, message: 'Choose Pro.' });
    expect(await code(await POST(makeReq()))).toBe('plan_required');
    expect(completeStructuredMock).not.toHaveBeenCalled();
    expectRefusalLogged('plan_required');
  });

  it('logs a key that disappeared between the configuration check and the call', async () => {
    completeStructuredMock.mockRejectedValue(new GeminiNotConfiguredError());
    const response = await POST(makeReq());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe('recognition_not_configured');
    expectRefusalLogged('recognition_not_configured');
  });

  it('validates the clip shape', async () => {
    expect(await code(await POST(makeReq(clipBody({ frames: [] }))))).toBe('validation_error');
    expect(await code(await POST(makeReq('{not json')))).toBe('bad_json');
    expect(completeStructuredMock).not.toHaveBeenCalled();
  });

  // Every exit below used to answer without a line of its own, so a helper
  // whose clips all stopped here looked, from the server, like one sending none.
  describe('refusals that used to be silent', () => {
    function expectOnlyRefusal(fields: Record<string, unknown>) {
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('camera clip refused before reading', {
        subsystem: 'web:vision',
        ...fields,
      });
      expect(logger.error).not.toHaveBeenCalled();
      expectNothingSentLogged();
    }

    it('logs a rejected helper token without the token', async () => {
      authenticateAgentMock.mockResolvedValue(null);
      const response = await POST(makeReq());
      expect(response.status).toBe(401);
      expect(await code(response)).toBe('unauthorized');
      expectOnlyRefusal({
        organization_id: null,
        camera_id: null,
        code: 'unauthorized',
        bearer_present: true,
      });
    });

    it('says when the helper sent no token at all', async () => {
      authenticateAgentMock.mockResolvedValue(null);
      const request = makeReq();
      request.headers.delete('authorization');
      expect((await POST(request)).status).toBe(401);
      expectOnlyRefusal({
        organization_id: null,
        camera_id: null,
        code: 'unauthorized',
        bearer_present: false,
      });
    });

    it('logs a helper too old for the server', async () => {
      authenticateAgentMock.mockRejectedValue(new AgentUpdateRequiredError());
      const response = await POST(makeReq());
      expect(response.status).toBe(503);
      expect(await code(response)).toBe('helper_update_required');
      expectOnlyRefusal({
        organization_id: null,
        camera_id: null,
        code: 'helper_update_required',
      });
    });

    it.each([
      [429, 'rate_limited'],
      [503, 'rate_limit_unavailable'],
    ])('logs the AI limiter answering %i', async (status, refusal) => {
      checkRateLimitMock.mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: { code: refusal } }), { status }),
      );
      const response = await POST(makeReq());
      expect(response.status).toBe(status);
      expect(await code(response)).toBe(refusal);
      expect(completeStructuredMock).not.toHaveBeenCalled();
      expectOnlyRefusal({ organization_id: 'org-1', camera_id: null, code: refusal });
    });

    it('logs a contract the server does not offer', async () => {
      const request = makeReq();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v3');
      const response = await POST(request);
      expect(response.status).toBe(422);
      expect(await code(response)).toBe('unsupported_recognition_contract');
      expectOnlyRefusal({
        organization_id: 'org-1',
        camera_id: null,
        code: 'unsupported_recognition_contract',
      });
    });

    it('logs a clip over the route ceiling without its content', async () => {
      const response = await POST(makeReq('Z'.repeat(4 * 1024 * 1024 + 1)));
      expect(response.status).toBe(413);
      expect(await code(response)).toBe('payload_too_large');
      expect(completeStructuredMock).not.toHaveBeenCalled();
      expectOnlyRefusal({ organization_id: 'org-1', camera_id: null, code: 'payload_too_large' });
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('ZZZZ');
    });

    it('logs a body that is not JSON without its content', async () => {
      const response = await POST(makeReq('{not json, camera secret-ish'));
      expect(response.status).toBe(400);
      expect(await code(response)).toBe('bad_json');
      expectOnlyRefusal({ organization_id: 'org-1', camera_id: null, code: 'bad_json' });
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('secret-ish');
    });

    it('logs which fields broke the clip contract, never their values', async () => {
      const response = await POST(makeReq(clipBody({ frames: [] })));
      expect(response.status).toBe(422);
      expect(await code(response)).toBe('validation_error');
      expectOnlyRefusal({
        organization_id: 'org-1',
        camera_id: CAM_ID,
        code: 'validation_error',
        issues: [{ path: 'frames', code: 'too_small' }],
      });
    });

    it('names a bad frame by position and leaves its bytes out', async () => {
      const response = await POST(
        makeReq(
          clipBody({
            frames: [
              { t: 0, jpeg_b64: 'not base64, frame-bytes-here!' },
              { t: 0.25, jpeg_b64: FRAME },
            ],
          }),
        ),
      );
      expect(response.status).toBe(422);
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip refused before reading',
        expect.objectContaining({
          code: 'validation_error',
          camera_id: CAM_ID,
          issues: [expect.objectContaining({ path: 'frames.0.jpeg_b64' })] as unknown,
        }),
      );
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('frame-bytes-here');
    });

    it('never names a camera id the clip could not prove is one', async () => {
      const response = await POST(makeReq(clipBody({ camera_id: 'camera-from-nowhere' })));
      expect(response.status).toBe(422);
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip refused before reading',
        expect.objectContaining({ code: 'validation_error', camera_id: null }),
      );
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
        'camera-from-nowhere',
      );
    });
  });

  it('names the org beside a camera lookup outage, in its one error line', async () => {
    loadOwnedActiveAgentCameraMock.mockRejectedValue(new AgentCameraLookupError());
    const response = await POST(makeReq());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe('camera_lookup_unavailable');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('agent recognize camera lookup failed', {
      code: 'camera_lookup_unavailable',
      organization_id: 'org-1',
      camera_id: CAM_ID,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reports a transient recognizer failure as 502 without billing it', async () => {
    completeStructuredMock.mockRejectedValue(new GeminiError('gemini answered 503', 503));
    const response = await POST(makeReq());
    expect(response.status).toBe(502);
    expect(await code(response)).toBe('recognizer_unavailable');
    expect(recordAiUsageMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'camera clip recognition failed',
      expect.objectContaining({
        organization_id: 'org-1',
        camera_id: CAM_ID,
        status: 503,
        provider_ms: expect.any(Number) as unknown,
      }),
    );
    expect(logger.alert).not.toHaveBeenCalled();
  });

  it('keeps 502 for a deadline that passed before any reply arrived', async () => {
    completeStructuredMock.mockRejectedValue(new GeminiError('gemini request timed out', null));
    const response = await POST(makeReq());
    expect(response.status).toBe(502);
    expect(await code(response)).toBe('recognizer_unavailable');
    expect(recordAiUsageMock).not.toHaveBeenCalled();
  });

  describe('through the real Gemini client, provider stubbed', () => {
    /** No network: the real client and its real errors, over a canned provider answer. */
    async function providerAnswers(answer: () => Response) {
      const actual = await vi.importActual<{ completeStructured: typeof completeStructured }>(
        '@/lib/gemini/client',
      );
      const fetchImpl = vi.fn(() => Promise.resolve(answer()));
      completeStructuredMock.mockImplementation((request: GeminiStructuredRequest) =>
        actual.completeStructured(request, { fetchImpl, sleep: () => Promise.resolve() }),
      );
      return fetchImpl;
    }

    function stoppedEarly(finishReason: string, usage?: Record<string, number>) {
      return () =>
        new Response(
          JSON.stringify({
            model: 'gemini-3.8-flash-001',
            choices: [{ finish_reason: finishReason, message: { content: '{"movements":[{"sec' } }],
            ...(usage ? { usage } : {}),
          }),
          { status: 200 },
        );
    }

    it.each(['length', 'content_filter'])(
      'meters a billed reply that stopped early (%s) and answers 422 so it is not sent again',
      async (finishReason) => {
        const fetchImpl = await providerAnswers(
          stoppedEarly(finishReason, {
            prompt_tokens: 30000,
            completion_tokens: 8192,
            total_tokens: 38192,
          }),
        );
        const response = await POST(makeReq());
        expect(response.status).toBe(422);
        expect(await code(response)).toBe('reading_unusable');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
        expect(recordAiUsageMock).toHaveBeenCalledWith(
          expect.objectContaining({
            orgId: 'org-1',
            provider: 'gemini',
            kind: 'vision',
            model: 'gemini-3.8-flash-001',
            usage: { input_tokens: 30000, output_tokens: 8192 },
          }),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          'camera clip reading unusable',
          expect.objectContaining({
            subsystem: 'web:vision',
            organization_id: 'org-1',
            camera_id: CAM_ID,
            reason: 'stopped_early',
            finish_reason: finishReason,
            provider_ms: expect.any(Number) as unknown,
            attempts: 1,
            prompt_tokens: 30000,
            completion_tokens: 8192,
            reasoning_effort: 'low',
            max_tokens: 8192,
            usage_reported: true,
          }),
        );
        // Nothing to replay: a cached answer is a reading, never a refusal.
        expect(putIdempotentMock).not.toHaveBeenCalled();
      },
    );

    it('meters a billed reply with no usage block as unknown cost, not zero', async () => {
      await providerAnswers(stoppedEarly('length'));
      const response = await POST(makeReq());
      expect(response.status).toBe(422);
      expect(await code(response)).toBe('reading_unusable');
      // record.ts turns `usage: undefined` into a NULL cost and an ERROR line.
      expect(recordAiUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gemini-3.8-flash-001', usage: undefined }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip reading unusable',
        expect.objectContaining({ usage_reported: false }),
      );
    });

    it('meters a 200 cut off mid-body once and answers 422 without caching a refusal', async () => {
      const fetchImpl = await providerAnswers(() => {
        let chunks = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunks++ === 0) {
              controller.enqueue(new TextEncoder().encode('{"choices":['));
              return;
            }
            controller.error(new Error('connection ended mid-body'));
          },
        });
        return new Response(body, { status: 200 });
      });

      const response = await POST(makeReq());

      expect(response.status).toBe(422);
      expect(await code(response)).toBe('reading_unusable');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
      expect(recordAiUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          provider: 'gemini',
          kind: 'vision',
          model: 'gemini-3.8-flash',
          usage: undefined,
        }),
      );
      expect(putIdempotentMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip reading unusable',
        expect.objectContaining({
          reason: 'body_cut_off',
          usage_reported: false,
          attempts: 1,
          prompt_tokens: null,
          completion_tokens: null,
          thinking_tokens: null,
        }),
      );
    });

    it.each([400, 401, 402, 403, 404])(
      'answers provider %i with a non-retryable 424 and raises an alert',
      async (status) => {
        const fetchImpl = await providerAnswers(
          () => new Response(JSON.stringify({ error: { code: status } }), { status }),
        );
        const response = await POST(makeReq());
        // Never 401/403: the Helper reads those as its own link being rejected.
        expect(response.status).toBe(424);
        expect(await code(response)).toBe('recognizer_refused');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(recordAiUsageMock).not.toHaveBeenCalled();
        expect(logger.alert).toHaveBeenCalledWith(
          'camera clip recognizer refused',
          expect.objectContaining({
            subsystem: 'web:vision',
            organization_id: 'org-1',
            camera_id: CAM_ID,
            provider_status: status,
          }),
        );
      },
    );

    it('keeps 502 for a provider that stayed busy through every attempt', async () => {
      const fetchImpl = await providerAnswers(() => new Response('busy', { status: 503 }));
      const response = await POST(makeReq());
      expect(response.status).toBe(502);
      expect(await code(response)).toBe('recognizer_unavailable');
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(logger.alert).not.toHaveBeenCalled();
    });

    it('bills thinking tokens as output and still logs them beside a successful read', async () => {
      await providerAnswers(
        () =>
          new Response(
            JSON.stringify({
              model: 'gemini-3.8-flash-001',
              choices: [{ finish_reason: 'stop', message: { content: '{"movements":[]}' } }],
              usage: { prompt_tokens: 37704, completion_tokens: 10, total_tokens: 38530 },
            }),
            { status: 200 },
          ),
      );
      const request = makeReq();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
      const response = await POST(request);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: Record<string, unknown> };
      expect(Object.keys(body.data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
      expect(recordAiUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          // X-5: 816 thinking tokens billed as output (31,376 micros at 2026 prices).
          usage: { input_tokens: 37704, output_tokens: 826 },
          logExtra: expect.objectContaining({ thinking_tokens: 816 }) as unknown,
        }),
      );
      expect(logger.info).toHaveBeenCalledWith(
        'camera clip read',
        expect.objectContaining({
          thinking_tokens: 816,
          usage_reported: true,
          provider_ms: expect.any(Number) as unknown,
          attempts: 1,
          prompt_tokens: 37704,
          completion_tokens: 10,
          reasoning_effort: 'low',
          max_tokens: 8192,
          contract: 'room-catalog-v2',
          catalog_items: 1,
          catalog_truncated: false,
          movements_with_product: 0,
          movements_quantity_unchecked: 0,
          clip_span_ms: 250,
          max_frame_gap_ms: 250,
        }),
      );
    });
  });

  it('logs raw token counts independently of billed output and counts an unchecked quantity', async () => {
    completeStructuredMock.mockResolvedValueOnce({
      text: JSON.stringify({
        movements: [
          {
            seconds: 2,
            direction: 'removed',
            product: PRODUCT,
            selection: { status: 'matched', inventory_item_id: ITEM_ID },
            quantity_evidence: null,
          },
        ],
      }),
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 37704, output_tokens: 826 },
      promptTokens: 37704,
      completionTokens: 10,
      thinkingTokens: 816,
      attempts: 2,
    });
    const request = makeReq();
    request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
    const response = await POST(request);
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: Record<string, unknown> };
    expect(Object.keys(data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
    expect(logger.info).toHaveBeenCalledWith(
      'camera clip read',
      expect.objectContaining({
        prompt_tokens: 37704,
        completion_tokens: 10,
        thinking_tokens: 816,
        attempts: 2,
        // keeps-identity-v2: the product stays; only its evidence goes.
        movements_with_product: 1,
        movements_quantity_unchecked: 1,
      }),
    );
    expect(recordAiUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: { input_tokens: 37704, output_tokens: 826 },
      }),
    );
    expectNothingSentLogged();
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(PRODUCT.visible_text);
  });

  it('measures only the provider call, excluding metering and frame-quality work', async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    measureClipQualityMock.mockResolvedValueOnce(UNMEASURED);
    completeStructuredMock.mockImplementationOnce(() => {
      now += 25;
      return Promise.resolve({
        text: '{"movements":[]}',
        model: 'gemini-3.8-flash-001',
        usage: undefined,
      });
    });
    recordAiUsageMock.mockImplementationOnce(() => {
      now += 200;
      return Promise.resolve();
    });
    try {
      expect((await POST(makeReq())).status).toBe(200);
      expect(logger.info).toHaveBeenCalledWith(
        'camera clip read',
        expect.objectContaining({
          provider_ms: 25,
        }),
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('meters an unusable reply even when it carries no reading at all', async () => {
    completeStructuredMock.mockRejectedValue(
      new GeminiUnusableReplyError('gemini reply arrived after the deadline', 'late', {
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 10, output_tokens: 5 },
        thinkingTokens: null,
      }),
    );
    const response = await POST(makeReq());
    expect(response.status).toBe(422);
    expect(await code(response)).toBe('reading_unusable');
    expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
  });

  it('never meters a refusal', async () => {
    completeStructuredMock.mockRejectedValue(new GeminiRefusedError(402));
    const response = await POST(makeReq());
    expect(response.status).toBe(424);
    expect(recordAiUsageMock).not.toHaveBeenCalled();
  });

  it('bills a malformed reading once and answers 422 so the helper does not retry it', async () => {
    completeStructuredMock.mockResolvedValue({
      text: '{"movements":[{"seconds":1,"direction":"sideways","product":null}]}',
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const response = await POST(makeReq());
    expect(response.status).toBe(422);
    expect(await code(response)).toBe('reading_malformed');
    expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'camera clip reading malformed',
      expect.objectContaining({
        subsystem: 'web:vision',
        organization_id: 'org-1',
        camera_id: CAM_ID,
        movement_count: 1,
        invalid_movement_indices: [0],
        provider_ms: expect.any(Number) as unknown,
      }),
    );
  });

  it('keeps a valid take beside a broken movement on the original contract too', async () => {
    completeStructuredMock.mockResolvedValue({
      text: JSON.stringify({
        movements: [
          { seconds: 2.2, direction: 'removed', product: PRODUCT },
          { seconds: 4.6, direction: 'added', product: { ...PRODUCT, quantity: 0 } },
        ],
      }),
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const response = await POST(makeReq());
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: Record<string, unknown> };
    expect(data.movements).toEqual([
      { seconds: 2.2, direction: 'removed', product: PRODUCT },
      { seconds: 4.6, direction: 'added', product: null },
    ]);
    expect(Object.keys(data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
    expect(logger.warn).toHaveBeenCalledWith('camera clip reading salvaged', {
      subsystem: 'web:vision',
      organization_id: 'org-1',
      camera_id: CAM_ID,
      movement_count: 2,
      salvaged_movement_indices: [1],
      reasons: ['movements.1.product.quantity (too_small)'],
      ...UNMEASURED,
    });
  });

  // WS4-T5: one numbers-only camera_clip_reads row per read that reached the model.
  describe('camera clip read rows', () => {
    function scheduledRows(): (ClipReadRecord | null)[] {
      return scheduleClipReadRecordMock.mock.calls.map(([row]) => row as ClipReadRecord | null);
    }

    /** The recorded production read: 37,704 prompt, 10 completion, 816 thinking. */
    async function recordedRead() {
      const actual = await vi.importActual<{ completeStructured: typeof completeStructured }>(
        '@/lib/gemini/client',
      );
      const answer = () =>
        new Response(
          JSON.stringify({
            model: 'gemini-3.8-flash-001',
            choices: [{ finish_reason: 'stop', message: { content: '{"movements":[]}' } }],
            usage: { prompt_tokens: 37704, completion_tokens: 10, total_tokens: 38530 },
          }),
          { status: 200 },
        );
      completeStructuredMock.mockImplementation((request: GeminiStructuredRequest) =>
        actual.completeStructured(request, {
          fetchImpl: () => Promise.resolve(answer()),
          sleep: () => Promise.resolve(),
        }),
      );
    }

    it('schedules one row for a read and answers exactly as before', async () => {
      await recordedRead();
      const request = makeReq();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
      const response = await POST(request);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: Record<string, unknown> };
      expect(Object.keys(body.data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
      expect(scheduleClipReadRecordMock).toHaveBeenCalledOnce();
      expect(scheduledRows()[0]).toEqual({
        organization_id: 'org-1',
        camera_id: CAM_ID,
        occurred_at: expect.any(String) as unknown,
        captured_at: '2026-09-26T12:00:00Z',
        contract: 'room-catalog-v2',
        model: 'gemini-3.8-flash-001',
        reasoning_effort: 'low',
        max_tokens: 8192,
        outcome: 'read',
        unusable_reason: null,
        finish_reason: 'stop',
        attempts: 1,
        provider_ms: expect.any(Number) as unknown,
        frames: 2,
        clip_span_ms: 250,
        max_frame_gap_ms: 250,
        prompt_tokens: 37704,
        completion_tokens: 10,
        thinking_tokens: 816,
        movements: 0,
        movements_with_product: 0,
        movements_quantity_unchecked: 0,
        movements_salvaged: 0,
        choices_demoted: 0,
        catalog_items: 1,
        catalog_truncated: false,
        quality: { quality_frames: 0 },
      });
    });

    it('records raw completion tokens and the movement counts, never a label', async () => {
      completeStructuredMock.mockResolvedValueOnce({
        text: JSON.stringify({
          movements: [
            {
              seconds: 2,
              direction: 'removed',
              product: PRODUCT,
              selection: { status: 'matched', inventory_item_id: ITEM_ID },
              quantity_evidence: null,
            },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 37704, output_tokens: 826 },
        promptTokens: 37704,
        completionTokens: 10,
        thinkingTokens: 816,
        attempts: 2,
      });
      const request = makeReq();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v2');
      expect((await POST(request)).status).toBe(200);
      expect(scheduledRows()).toEqual([
        expect.objectContaining({
          outcome: 'read',
          completion_tokens: 10,
          thinking_tokens: 816,
          attempts: 2,
          movements: 1,
          // #1098: a named product is kept when only its count is unchecked.
          movements_with_product: 1,
          movements_quantity_unchecked: 1,
        }),
      ]);
      const recorded = JSON.stringify(scheduledRows());
      expect(recorded).not.toContain(PRODUCT.visible_text);
      expect(recorded).not.toContain(PRODUCT.name);
      expect(recorded).not.toContain(FRAME);
    });

    it('records an unusable reply with its reason and finish reason', async () => {
      completeStructuredMock.mockRejectedValue(
        new GeminiUnusableReplyError(
          'gemini stopped early (length)',
          'stopped_early',
          {
            model: 'gemini-3.8-flash-001',
            usage: { input_tokens: 30000, output_tokens: 8192 },
            thinkingTokens: 4000,
            promptTokens: 30000,
            completionTokens: 4192,
            attempts: 1,
          },
          'length',
        ),
      );
      expect((await POST(makeReq())).status).toBe(422);
      expect(scheduledRows()).toEqual([
        expect.objectContaining({
          outcome: 'unusable',
          unusable_reason: 'stopped_early',
          finish_reason: 'length',
          prompt_tokens: 30000,
          completion_tokens: 4192,
          thinking_tokens: 4000,
          movements: null,
          contract: 'none',
          catalog_items: null,
        }),
      ]);
    });

    it('records the usage a malformed reading was metered with', async () => {
      completeStructuredMock.mockResolvedValue({
        text: '{"movements":[{"seconds":1,"direction":"sideways","product":null}]}',
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 10, output_tokens: 5 },
        promptTokens: 10,
        completionTokens: 5,
        thinkingTokens: 7,
        attempts: 1,
      });
      expect(await code(await POST(makeReq()))).toBe('reading_malformed');
      expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
      expect(scheduledRows()).toEqual([
        expect.objectContaining({
          outcome: 'malformed',
          finish_reason: 'stop',
          prompt_tokens: 10,
          completion_tokens: 5,
          thinking_tokens: 7,
          movements: null,
        }),
      ]);
    });

    it.each([
      ['refused', new GeminiRefusedError(402), 424],
      ['unavailable', new GeminiError('gemini answered 503', 503), 502],
    ] as const)('records a %s read with null tokens', async (outcome, error, status) => {
      completeStructuredMock.mockRejectedValue(error);
      expect((await POST(makeReq())).status).toBe(status);
      expect(scheduledRows()).toEqual([
        expect.objectContaining({
          outcome,
          model: 'gemini-3.8-flash',
          finish_reason: null,
          attempts: null,
          prompt_tokens: null,
          completion_tokens: null,
          thinking_tokens: null,
          provider_ms: expect.any(Number) as unknown,
          quality: null,
        }),
      ]);
    });

    it('records nothing for a clip refused before reading, a cached answer or no key', async () => {
      assertAiCreditMock.mockResolvedValueOnce(
        Response.json({ ok: false, error: { code: 'ai_credit_exhausted' } }, { status: 402 }),
      );
      expect((await POST(makeReq())).status).toBe(402);
      loadCameraPlanAccessMock.mockResolvedValueOnce({ allowed: false, message: 'Pro only' });
      expect((await POST(makeReq())).status).toBe(403);
      getIdempotentMock.mockResolvedValueOnce({
        movements: [],
        model_id: 'cached',
        policy_id: 'cached',
      });
      expect((await POST(makeReq())).status).toBe(200);
      completeStructuredMock.mockRejectedValueOnce(new GeminiNotConfiguredError());
      expect((await POST(makeReq())).status).toBe(503);
      expect(completeStructuredMock).toHaveBeenCalledOnce();
      expect(scheduleClipReadRecordMock).not.toHaveBeenCalled();
    });
  });

  // 2026-10-12: one camera sent ~30 clips and 29 read as empty. Nobody may look at
  // the footage, so the read line carries numbers about the frames instead.
  describe('clip image quality', () => {
    let shelf: { t: number; jpeg_b64: string };
    let dark: { t: number; jpeg_b64: string };

    beforeAll(async () => {
      shelf = await clipFrame(shelfScene(), 0);
      dark = await clipFrame(solid([10, 10, 10]), 0.25);
    });

    function readLines(): Record<string, unknown>[] {
      return vi
        .mocked(logger.info)
        .mock.calls.filter(([message]) => message === 'camera clip read')
        .map(([, fields]) => fields!);
    }

    it('logs numbers about the frames beside the read and answers byte for byte as before', async () => {
      const measuredResponse = await POST(makeReq(clipBody({ frames: [shelf, dark] })));
      const unmeasuredResponse = await POST(makeReq());
      expect(measuredResponse.status).toBe(200);
      const measuredText = await measuredResponse.text();
      // The Helper parses this strictly: exactly the answer, whatever was measured.
      expect(measuredText).toBe(
        JSON.stringify({
          ok: true,
          data: {
            movements: [{ seconds: 2.2, direction: 'removed', product: PRODUCT }],
            model_id: clipModelId('gemini-3.8-flash-001'),
            policy_id: clipPolicyId('gemini-3.8-flash-001', SAMPLING, true),
          },
        }),
      );
      expect(await unmeasuredResponse.text()).toBe(measuredText);

      const [measured, unmeasured] = readLines();
      expect(measured).toEqual({
        subsystem: 'web:vision',
        organization_id: 'org-1',
        camera_id: CAM_ID,
        frames: 2,
        captured_at: '2026-09-26T12:00:00Z',
        reach_entry_s: 2,
        reach_exit_s: 4,
        frame_times_s: [0, 0.25],
        movements: 1,
        model: 'gemini-3.8-flash-001',
        usage_reported: true,
        thinking_tokens: undefined,
        provider_ms: expect.any(Number) as unknown,
        attempts: undefined,
        prompt_tokens: undefined,
        completion_tokens: undefined,
        reasoning_effort: 'low',
        max_tokens: 8192,
        contract: 'none',
        catalog_items: undefined,
        catalog_truncated: undefined,
        movements_with_product: 1,
        movements_quantity_unchecked: 0,
        clip_span_ms: 250,
        max_frame_gap_ms: 250,
        quality_sampled_frames: 2,
        quality_frames: 2,
        quality_masked_frames: 0,
        quality_ms: expect.any(Number) as unknown,
        luma_p10: expect.any(Number) as unknown,
        luma_p50: expect.any(Number) as unknown,
        luma_p90: expect.any(Number) as unknown,
        contrast_p10: expect.any(Number) as unknown,
        contrast_p50: expect.any(Number) as unknown,
        contrast_p90: expect.any(Number) as unknown,
        sharpness_p10: expect.any(Number) as unknown,
        sharpness_p50: expect.any(Number) as unknown,
        sharpness_p90: expect.any(Number) as unknown,
      });
      // The dark frame sits at the low end of the clip, the shelf at the high end
      // (two frames: p10 and p90 lie a tenth of the way in from each).
      expect(measured!.luma_p10).toBeLessThan(30);
      expect(measured!.luma_p90).toBeGreaterThan(80);
      // A clip it could not decode still reads, and says why it has no numbers.
      expect(unmeasured).toEqual(expect.objectContaining(UNMEASURED));
      expect(unmeasured).not.toHaveProperty('luma_p50');

      // Numbers about the frames, never the frames.
      const logged = JSON.stringify(
        [logger.debug, logger.info, logger.warn, logger.error, logger.alert].map(
          (fn) => vi.mocked(fn).mock.calls,
        ),
      );
      expect(logged).not.toContain(shelf.jpeg_b64.slice(0, 64));
      expect(logged).not.toContain(dark.jpeg_b64.slice(0, 64));
      expectNothingSentLogged();
    });

    it('keeps the capture timeline for an empty reading without retaining images or changing the reply', async () => {
      completeStructuredMock.mockResolvedValue({
        text: '{"movements":[]}',
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 10, output_tokens: 5 },
      });
      const times = [1, 2, 4.75, 5.25, 7.5];
      const response = await POST(
        makeReq(clipBody({ frames: times.map((t) => ({ t, jpeg_b64: FRAME })) })),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: Record<string, unknown> };
      expect(body.data).toEqual({
        movements: [],
        model_id: clipModelId('gemini-3.8-flash-001'),
        policy_id: clipPolicyId('gemini-3.8-flash-001', SAMPLING, true),
      });
      expect(readLines()).toEqual([
        expect.objectContaining({
          captured_at: '2026-09-26T12:00:00Z',
          reach_entry_s: 2,
          reach_exit_s: 4,
          frame_times_s: times,
          movements: 0,
          clip_span_ms: 6500,
          max_frame_gap_ms: 2750,
        }),
      ]);
      expectNothingSentLogged();
    });

    it('measures while the model reads: the paid call goes out first', async () => {
      const body = clipBody({ frames: [shelf, dark] });
      await POST(makeReq(body));
      expect(measureClipQualityMock).toHaveBeenCalledTimes(1);
      expect(measureClipQualityMock).toHaveBeenCalledWith(body.frames);
      expect(completeStructuredMock.mock.invocationCallOrder[0]).toBeLessThan(
        measureClipQualityMock.mock.invocationCallOrder[0]!,
      );
    });

    it('measures a sample of a long clip and still sends the model every frame', async () => {
      const frames = Array.from({ length: 32 }, (_, i) => ({ t: i * 0.25, jpeg_b64: FRAME }));
      const response = await POST(makeReq(clipBody({ frames })));
      expect(response.status).toBe(200);
      const request = completeStructuredMock.mock.calls[0]?.[0] as { content: unknown[] };
      // The prompt, then a time label and an image for every one of the 32 frames.
      expect(request.content).toHaveLength(1 + 2 * 32);
      expect(JSON.stringify(request.content).split(FRAME)).toHaveLength(32 + 1);
      expect(readLines()).toEqual([
        expect.objectContaining({
          frames: 32,
          quality_sampled_frames: 12,
          quality_frames: 0,
          quality_error: 'decode_failed',
        }),
      ]);
    });

    it('measures nothing for a clip the model never reads', async () => {
      getIdempotentMock.mockResolvedValueOnce(helperReply);
      expect((await POST(makeReq())).status).toBe(200);
      assertAiCreditMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
          status: 402,
        }),
      );
      expect((await POST(makeReq())).status).toBe(402);
      expect(measureClipQualityMock).not.toHaveBeenCalled();
    });

    it('logs why it could not measure and answers the reading all the same', async () => {
      measureClipQualityMock.mockResolvedValueOnce({
        quality_sampled_frames: 2,
        quality_frames: 0,
        quality_masked_frames: 0,
        quality_ms: 2,
        quality_error: 'unavailable',
      });
      const response = await POST(makeReq(clipBody({ frames: [shelf, dark] })));
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      expect(Object.keys(data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
      expect(readLines()[0]).toEqual(
        expect.objectContaining({ quality_frames: 0, quality_error: 'unavailable' }),
      );
    });

    it('puts the numbers on the lines for readings it could not use', async () => {
      completeStructuredMock.mockRejectedValueOnce(
        new GeminiUnusableReplyError('gemini reply arrived after the deadline', 'late', {
          model: 'gemini-3.8-flash-001',
          usage: { input_tokens: 10, output_tokens: 5 },
          thinkingTokens: null,
        }),
      );
      expect((await POST(makeReq())).status).toBe(422);
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip reading unusable',
        expect.objectContaining(UNMEASURED),
      );

      completeStructuredMock.mockResolvedValueOnce({
        text: '{"movements":[{"seconds":1,"direction":"sideways","product":null}]}',
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 10, output_tokens: 5 },
      });
      const malformed = await POST(makeReq(clipBody({ frames: [shelf, dark] })));
      expect(await code(malformed)).toBe('reading_malformed');
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip reading malformed',
        expect.objectContaining({ quality_frames: 2, luma_p50: expect.any(Number) as unknown }),
      );
    });

    it('adds nothing to a refusal from the recognizer, which never saw the frames', async () => {
      completeStructuredMock.mockRejectedValueOnce(new GeminiRefusedError(402));
      expect((await POST(makeReq())).status).toBe(424);
      expect(logger.alert).toHaveBeenCalledWith(
        'camera clip recognizer refused',
        expect.not.objectContaining({ quality_frames: expect.anything() as unknown }),
      );
    });
  });

  describe('negotiated room catalog', () => {
    function catalogRequest() {
      const request = makeReq();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v1');
      return request;
    }

    beforeEach(() => {
      completeStructuredMock.mockResolvedValue({
        text: JSON.stringify({
          movements: [
            {
              seconds: 2.2,
              direction: 'removed',
              product: PRODUCT,
              selection: { status: 'matched', inventory_item_id: ITEM_ID },
            },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1400, output_tokens: 60 },
      });
    });

    it('loads only the verified room and returns selection separately from observed label and quantity', async () => {
      const response = await POST(catalogRequest());
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      expect(loadRoomProductCatalogMock).toHaveBeenCalledWith({}, 'org-1', ROOM_ID);
      expect(data.movements).toEqual([
        {
          seconds: 2.2,
          direction: 'removed',
          product: PRODUCT,
          catalog_selection: {
            contract: 'room-catalog-v1',
            snapshot_id: CATALOG.snapshot_id,
            status: 'matched',
            inventory_item_id: ITEM_ID,
          },
        },
      ]);
      expect(data.policy_id).toBe(catalogClipPolicyId('gemini-3.8-flash-001', SAMPLING, CATALOG));
      expect(Object.keys(data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
      expect(completeStructuredMock).toHaveBeenCalledWith(
        expect.objectContaining({ schemaName: 'room_catalog_clip_reading' }),
      );
      expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
    });

    it('fails before upload or billing when the catalog cannot be loaded', async () => {
      loadRoomProductCatalogMock.mockRejectedValue(new Error('database unavailable'));
      const response = await POST(catalogRequest());
      expect(response.status).toBe(503);
      expect(await code(response)).toBe('room_catalog_unavailable');
      expect(completeStructuredMock).not.toHaveBeenCalled();
      expect(recordAiUsageMock).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'camera room catalog unavailable',
        expect.objectContaining({ organization_id: 'org-1', camera_id: CAM_ID }),
      );
    });

    it('does not disclose a catalog for an invalid capture room', async () => {
      loadCaptureContextMock.mockResolvedValue({
        ok: false,
        status: 409,
        code: 'camera_room_changed',
        message: 'changed',
      });
      expect((await POST(catalogRequest())).status).toBe(409);
      expect(loadRoomProductCatalogMock).not.toHaveBeenCalled();
      expect(completeStructuredMock).not.toHaveBeenCalled();
    });

    it('binds cached replies to catalog, model, agent and clip context', async () => {
      await POST(catalogRequest());
      const originalKey = getIdempotentMock.mock.calls.at(-1)?.[1] as string;
      expect(originalKey).not.toBe('recognize:request-12345');
      await POST(catalogRequest());
      expect(getIdempotentMock.mock.calls.at(-1)?.[1]).toBe(originalKey);
      loadRoomProductCatalogMock.mockResolvedValue({
        ...CATALOG,
        snapshot_id: `sha256:${'b'.repeat(64)}`,
      });
      await POST(catalogRequest());
      expect(getIdempotentMock.mock.calls.at(-1)?.[1]).not.toBe(originalKey);
      loadRoomProductCatalogMock.mockResolvedValue(CATALOG);
      authenticateAgentMock.mockResolvedValue({ agentId: 'ag-2', organizationId: 'org-1' });
      await POST(catalogRequest());
      expect(getIdempotentMock.mock.calls.at(-1)?.[1]).not.toBe(originalKey);
    });

    it('answers an ungrounded twin choice as uncertain and counts it in the log', async () => {
      const twin = '44444444-4444-4444-a444-444444444444';
      loadRoomProductCatalogMock.mockResolvedValue({
        ...CATALOG,
        items: [
          ...CATALOG.items,
          {
            ...CATALOG.items[0]!,
            inventory_item_id: twin,
            display_name: 'Leader Alcohol 70% 16 oz',
          },
        ],
      });
      completeStructuredMock.mockResolvedValue({
        text: JSON.stringify({
          movements: [
            {
              seconds: 2.2,
              direction: 'removed',
              product: { ...PRODUCT, variant: '70%', visible_text: 'LEADER Rubbing Alcohol 70%' },
              selection: { status: 'matched', inventory_item_id: ITEM_ID },
            },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1400, output_tokens: 60 },
      });
      const response = await POST(catalogRequest());
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as {
        data: { movements: { catalog_selection: unknown }[] };
      };
      expect(data.movements[0]?.catalog_selection).toEqual({
        contract: 'room-catalog-v1',
        snapshot_id: CATALOG.snapshot_id,
        status: 'uncertain',
        inventory_item_id: null,
      });
      expect(logger.warn).toHaveBeenCalledWith('camera catalog choice demoted', {
        subsystem: 'web:vision',
        organization_id: 'org-1',
        camera_id: CAM_ID,
        rule: 'grounded-v1',
        demoted: 1,
        movements: 1,
      });
    });

    it('logs no demotion for a choice its reading supports', async () => {
      await POST(catalogRequest());
      expect(logger.warn).not.toHaveBeenCalledWith(
        'camera catalog choice demoted',
        expect.anything(),
      );
    });

    it('logs which movement voided a catalog reading beside a good one', async () => {
      completeStructuredMock.mockResolvedValue({
        text: JSON.stringify({
          movements: [
            {
              seconds: 2.2,
              direction: 'removed',
              product: PRODUCT,
              selection: { status: 'matched', inventory_item_id: ITEM_ID },
            },
            { seconds: 3.1, direction: 'sideways', product: null, selection: null },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1400, output_tokens: 60 },
      });
      const response = await POST(catalogRequest());
      expect(response.status).toBe(422);
      expect(await code(response)).toBe('reading_malformed');
      expect(logger.warn).toHaveBeenCalledWith('camera clip reading malformed', {
        subsystem: 'web:vision',
        organization_id: 'org-1',
        camera_id: CAM_ID,
        message: expect.stringMatching(/movements\.1\.direction.*invalid_value/) as unknown,
        movement_count: 2,
        invalid_movement_indices: [1],
        provider_ms: expect.any(Number) as unknown,
        ...UNMEASURED,
      });
    });

    // Both replies are the shapes production saw on 2026-10-12: a name Gemini left
    // empty voided the whole reading, and the take beside it was lost.
    const UNREADABLE = {
      ...PRODUCT,
      name: '',
      identity_readable: false,
      visible_text: 'PRIVATE SHELF WORDS',
    };
    const QUESTION_SELECTION = {
      contract: 'room-catalog-v1',
      snapshot_id: CATALOG.snapshot_id,
      status: 'uncertain',
      inventory_item_id: null,
    };

    it('keeps the take and turns the movement with an empty name into a question', async () => {
      completeStructuredMock.mockResolvedValue({
        text: JSON.stringify({
          movements: [
            {
              seconds: 2.2,
              direction: 'removed',
              product: PRODUCT,
              selection: { status: 'matched', inventory_item_id: ITEM_ID },
            },
            {
              seconds: 4.6,
              direction: 'removed',
              product: UNREADABLE,
              selection: { status: 'uncertain', inventory_item_id: null },
            },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1400, output_tokens: 60 },
      });
      const response = await POST(catalogRequest());
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      // Exactly the answer installed Helpers parse: no field added for the salvage.
      expect(Object.keys(data).sort()).toEqual(['model_id', 'movements', 'policy_id']);
      expect(data.movements).toEqual([
        {
          seconds: 2.2,
          direction: 'removed',
          product: PRODUCT,
          catalog_selection: {
            ...QUESTION_SELECTION,
            status: 'matched',
            inventory_item_id: ITEM_ID,
          },
        },
        // A null product: the Helper asks a person (movement_unreadable).
        {
          seconds: 4.6,
          direction: 'removed',
          product: null,
          catalog_selection: QUESTION_SELECTION,
        },
      ]);
      expect(data.policy_id).toBe(catalogClipPolicyId('gemini-3.8-flash-001', SAMPLING, CATALOG));
      expect(recordAiUsageMock).toHaveBeenCalledTimes(1);
      expect(putIdempotentMock).toHaveBeenCalledWith('org-1', expect.any(String), data);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('camera clip reading salvaged', {
        subsystem: 'web:vision',
        organization_id: 'org-1',
        camera_id: CAM_ID,
        movement_count: 2,
        salvaged_movement_indices: [1],
        reasons: ['movements.1.product.name (too_small)'],
        ...UNMEASURED,
      });
      const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
      expect(logged).not.toContain('PRIVATE SHELF WORDS');
      expect(logged).not.toContain(PRODUCT.name);
      expectNothingSentLogged();
    });

    it('asks about a lone movement with an empty name instead of answering 422', async () => {
      completeStructuredMock.mockResolvedValue({
        text: JSON.stringify({
          movements: [
            {
              seconds: 1.8,
              direction: 'added',
              product: UNREADABLE,
              selection: { status: 'uncertain', inventory_item_id: null },
            },
          ],
        }),
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 1400, output_tokens: 60 },
      });
      const response = await POST(catalogRequest());
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      expect(data.movements).toEqual([
        { seconds: 1.8, direction: 'added', product: null, catalog_selection: QUESTION_SELECTION },
      ]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        'camera clip reading malformed',
        expect.anything(),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        'camera clip reading salvaged',
        expect.objectContaining({ movement_count: 1, salvaged_movement_indices: [0] }),
      );
    });

    it('logs nothing salvaged for a reading that kept its contract', async () => {
      await POST(catalogRequest());
      expect(logger.warn).not.toHaveBeenCalledWith(
        'camera clip reading salvaged',
        expect.anything(),
      );
    });

    it('rejects an unsupported contract before a paid call', async () => {
      const request = catalogRequest();
      request.headers.set(ROOM_CATALOG_HEADER, 'room-catalog-v3');
      const response = await POST(request);
      expect(response.status).toBe(422);
      expect(await code(response)).toBe('unsupported_recognition_contract');
      expect(completeStructuredMock).not.toHaveBeenCalled();
    });
  });
});
