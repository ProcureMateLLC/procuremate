import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';

// Hoist shared mock refs before any import.
const {
  rpcMock,
  fromMock,
  checkRateLimitMock,
  notifyOrgNeedsReviewMock,
  loggerWarnMock,
  loadOwnedAgentCameraMock,
  alertNewReviewCardMock,
  afterTasks,
} = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  fromMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  notifyOrgNeedsReviewMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  loadOwnedAgentCameraMock: vi.fn(),
  alertNewReviewCardMock: vi.fn(),
  afterTasks: [] as (() => unknown)[],
}));

// `after()` needs a live Next.js request scope. Collect what the route schedules
// so a test can prove it runs only after the response, and only when it should.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (task: () => unknown) => {
    afterTasks.push(task);
  },
}));

// The Desktop/bell review alert is its own best-effort module; the route only
// decides WHEN to schedule it.
vi.mock('@/lib/notifications/review-alert', () => ({
  alertNewReviewCard: alertNewReviewCardMock,
}));

vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: vi.fn().mockResolvedValue({ allowed: true, capacity: 6, allocated: 1 }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock, rpc: rpcMock }),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: checkRateLimitMock,
}));

// The results route pushes an iOS needs-review alert best-effort; stub it so we
// can assert it fires only on a fresh needs_review landing (not on auto-apply or
// idempotent re-delivery) without touching APNs.
vi.mock('@/lib/push/dispatch', () => ({
  notifyOrgNeedsReview: notifyOrgNeedsReviewMock,
  apnsConfigured: () => false,
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: loggerWarnMock, error: vi.fn(), alert: vi.fn() },
}));

vi.mock('@/lib/agent/cameras', () => ({
  loadOwnedAgentCamera: loadOwnedAgentCameraMock,
  AgentCameraLookupError: class AgentCameraLookupError extends Error {},
}));

// Operational auth applies the minimum version to already-paired helpers too;
// these endpoint tests exercise a supported helper unless a test overrides it.
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    pairingEnabled: false,
    minimumVersion: '99.0.0',
    isVersionSupported: () => true,
  },
}));

import { POST as postResults } from '../results/route';
import { POST as postHeartbeat } from '../heartbeat/route';
import { textResultIngestSchema } from '@/lib/agent/schemas';
import { monitoringConfigRevision } from '@/lib/cameras/monitoring-area';
import { routeAgentResult } from '@/lib/agent/result-routing';

// ---------------------------------------------------------------------------
// Mock Supabase builder helpers
// ---------------------------------------------------------------------------

/**
 * Build a fluent Supabase chain terminating with `maybeSingle()` → resolves
 * to `{ data, error }`.
 */
function maybeSingleChain(result: { data: unknown; error: unknown }) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue(result),
  };
  return chain;
}

/**
 * Build a fluent Supabase chain for `.insert().select().single()`.
 */
function insertSingleChain(result: { data: unknown; error: unknown }) {
  const singleMock = vi.fn().mockResolvedValue(result);
  const selectAfterInsert = vi.fn().mockReturnValue({ single: singleMock });
  const insertMock = vi.fn().mockReturnValue({ select: selectAfterInsert });
  const chain = {
    insert: insertMock,
    // expose for assertions
    _insert: insertMock,
    _single: singleMock,
  };
  return chain;
}

/**
 * Build a fluent Supabase chain for the post-gate status re-read
 * `.select('status').eq('id', …).maybeSingle()`.
 */
function statusReadChain(status: string | null, summary?: Record<string, unknown>) {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: status === null ? null : { status, summary },
      error: null,
    }),
  };
}

/**
 * Build a thenable Supabase chain for the bounded, content-filtered review count.
 */
function countChain(count: number) {
  const chain: Record<string, unknown> = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    gte: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    then: (
      res: (v: {
        data: { summary: unknown; pending_deltas: unknown[] }[];
        count: number;
        error: null;
      }) => unknown,
    ) =>
      res({
        data: Array.from({ length: count }, () => ({
          // A matched stock change — an unmatched delta (no catalog candidate)
          // is hidden from the queue by isUnrecognizedChange and must not count.
          summary: { event_type: 'shelf_change' },
          pending_deltas: [{ quantity: -1, inventory_item_id: 'ii-1' }],
        })),
        count,
        error: null,
      }),
  };
  return chain;
}

/** The open-review count read, failing the way PostgREST does: an error, no rows. */
function failingCountChain() {
  const chain: Record<string, unknown> = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    then: (res: (v: { data: null; error: { message: string } }) => unknown) =>
      res({ data: null, error: { message: 'count unavailable' } }),
  };
  return chain;
}

/**
 * Build a fluent Supabase chain for `.update().eq()`.
 */
function updateEqChain(result: { data: unknown; error: unknown }) {
  const eqMock = vi.fn().mockResolvedValue(result);
  const updateMock = vi.fn((_payload: Record<string, unknown>) => ({ eq: eqMock }));
  const chain = {
    update: updateMock,
    _update: updateMock,
    _eq: eqMock,
  };
  return chain;
}

function selectEqChain(result: { data: unknown; error: unknown }) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    then: (
      resolve: (value: { data: unknown; error: unknown }) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function updateFilteredChain(result: { data: unknown; error: unknown }) {
  const chain = {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    then: (
      resolve: (value: { data: unknown; error: unknown }) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

// ---------------------------------------------------------------------------
// Shared request factory helpers
// ---------------------------------------------------------------------------

const VALID_TOKEN = 'test-agent-token';
const AGENT_ID = 'ag-1';
const ORG_ID = 'o-1';
const CAM_ID = '11111111-1111-4111-a111-111111111111';
const ROOM_ID = '22222222-2222-4222-a222-222222222222';
const SECOND_CAM_ID = '33333333-3333-4333-a333-333333333333';
const RESULT_ID = 'res-1';
const MONITORING_BOX = { x: 0.1, y: 0.2, width: 0.5, height: 0.25 };
const CONFIG_REVISION = monitoringConfigRevision(ROOM_ID, MONITORING_BOX);
const CATALOG_VERSION = 'catalog-v1';
const AUTHED_AGENT_ROW = {
  id: AGENT_ID,
  organization_id: ORG_ID,
  status: 'online',
  agent_version: '0.2.0',
};

function makeResultsReq(overrides?: { token?: string; body?: Record<string, unknown> }) {
  const token = overrides?.token ?? VALID_TOKEN;
  const body = {
    camera_id: CAM_ID,
    agent_request_id: 'request-id-123456',
    captured_at: new Date().toISOString(),
    room_id: ROOM_ID,
    config_revision: CONFIG_REVISION,
    catalog_version: CATALOG_VERSION,
    outcome: 'confident_change',
    change: {
      item_name: 'Listerine Total Care',
      quantity: 2,
      direction: 'taken',
      confidence: 0.97,
    },
    ...(overrides?.body ?? {}),
  };
  return new Request('http://test/api/agent/results', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function makeHeartbeatReq(overrides?: { token?: string; body?: Record<string, unknown> }) {
  const token = overrides?.token ?? VALID_TOKEN;
  const body = overrides?.body ?? { agent_version: '1.2.3', status: 'online' };
  return new Request('http://test/api/agent/heartbeat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error: { code: string } };
  return body.error.code;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  checkRateLimitMock.mockReset();
  notifyOrgNeedsReviewMock.mockReset();
  notifyOrgNeedsReviewMock.mockResolvedValue(undefined);
  alertNewReviewCardMock.mockReset();
  alertNewReviewCardMock.mockResolvedValue(undefined);
  afterTasks.length = 0;
  loggerWarnMock.mockReset();
  loadOwnedAgentCameraMock.mockReset();
  vi.mocked(loadCameraPlanAccess).mockReset();
  vi.mocked(loadCameraPlanAccess).mockResolvedValue({
    allowed: true,
    capacity: 6,
    trialEndsAt: null,
    allocated: 1,
    message: '',
  });
  loadOwnedAgentCameraMock.mockResolvedValue({
    ok: true,
    camera: {
      cameraId: CAM_ID,
      organizationId: ORG_ID,
      agentId: AGENT_ID,
    },
  });
  // Default: rate limit passes
  checkRateLimitMock.mockResolvedValue(null);
});

/**
 * Wire `fromMock` for authentication, replay, capture context and result writes.
 * Camera ownership and plan access have separate mocks above.
 *
 * Call order for the results route:
 *   1. from('agents') — auth check → maybeSingle → agent row
 *   2. from('inference_results') — exact idempotency preflight
 *   3. from('rooms'/'zones') — capture context (new facts only, after access checks)
 *   4. from('inference_results') — insert → select → single → inserted row
 *   5. from('inference_results') — post-gate status + evidence re-read (always)
 *   6. from('inference_results') — open-review head count (fresh needs_review only)
 *
 * Call order for the heartbeat route:
 *   1. from('agents')  — auth check   → maybySingle → agent row
 *   2. from('agents')  — update       → eq          → ok
 */
function wireFromMock(
  options: {
    insertedId?: string;
    gatedStatus?: string; // status the gate left on the row (drives the push)
    gatedSummary?: Record<string, unknown>;
    openCount?: number; // open needs_review count returned to the push
    /** The open-review count read fails instead. */
    openCountFails?: boolean;
    /** Cameras assigned to the capture room now; empty means the camera moved away. */
    roomCameraIds?: string[];
    /** Room lookup misses entirely (unknown room / wrong org). */
    roomMissing?: boolean;
    captureEpoch?: string;
    /** Current validated area stored for this camera. */
    monitoringBox?: unknown;
    monitoringAreaMissing?: boolean;
    /** Exact prior delivery found by the idempotency preflight. */
    replay?: { id: string; status: string } | null;
    replayError?: { message: string } | null;
  } = {},
) {
  const {
    insertedId = RESULT_ID,
    gatedStatus = 'approved',
    gatedSummary,
    openCount = 0,
    openCountFails = false,
    roomCameraIds = [CAM_ID],
    roomMissing = false,
    captureEpoch,
    monitoringBox = MONITORING_BOX,
    monitoringAreaMissing = false,
    replay = null,
    replayError = null,
  } = options;

  const agentAuthChain = maybeSingleChain({
    data: AUTHED_AGENT_ROW,
    error: null,
  });
  const insertChain = insertSingleChain({
    data: { id: insertedId, status: 'pending' },
    error: null,
  });
  const replayChain = maybeSingleChain({ data: replay, error: replayError });
  const roomChain = maybeSingleChain({
    data: roomMissing
      ? null
      : {
          id: ROOM_ID,
          cameras: roomCameraIds.map((id) => ({ id })),
          camera_stock_state: { capture_epoch: captureEpoch },
        },
    error: null,
  });
  const zoneChain = maybeSingleChain({
    data: monitoringAreaMissing
      ? null
      : { bounding_box: monitoringBox, created_at: '2026-09-01T00:00:00.000Z' },
    error: null,
  });
  const agentUpdateChain = updateEqChain({ data: null, error: null });
  const openCountChain = () => (openCountFails ? failingCountChain() : countChain(openCount));

  let agentCallCount = 0;
  let inferenceCallCount = 0;
  // The heartbeat's last write: what the Helper said about itself.
  const healthChain = { upsert: vi.fn().mockResolvedValue({ data: null, error: null }) };

  fromMock.mockImplementation((table: string) => {
    if (table === 'agent_health') return healthChain;
    if (table === 'rooms') return roomChain;
    if (table === 'zones') return zoneChain;
    if (table === 'inference_results') {
      inferenceCallCount += 1;
      // 1st = replay preflight; 2nd = insert; 3rd = post-gate status;
      // 4th = open-review count.
      if (inferenceCallCount === 1) return replayChain;
      if (replay) {
        if (inferenceCallCount === 2) return statusReadChain(gatedStatus, gatedSummary);
        return openCountChain();
      }
      if (inferenceCallCount === 2) return insertChain;
      if (inferenceCallCount === 3) return statusReadChain(gatedStatus, gatedSummary);
      return openCountChain();
    }
    if (table === 'agents') {
      agentCallCount += 1;
      // First agents call = auth (select chain), second = update (update chain)
      if (agentCallCount === 1) return agentAuthChain;
      return agentUpdateChain;
    }
    return maybeSingleChain({ data: null, error: null });
  });

  return { agentUpdateChain, insertChain, replayChain, roomChain, zoneChain, healthChain };
}

// ---------------------------------------------------------------------------
// Tests: POST /api/agent/results
// ---------------------------------------------------------------------------

function makeSemanticRequest(extra: Record<string, unknown> = {}) {
  return new Request('http://test/api/agent/results', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${VALID_TOKEN}` },
    body: JSON.stringify({
      contract: 'semantic-v1',
      camera_id: CAM_ID,
      room_id: ROOM_ID,
      agent_request_id: 'semantic-event-1',
      captured_at: '2026-09-02T12:00:00Z',
      config_revision: CONFIG_REVISION,
      observation: {
        product: {
          name: 'Rice',
          brand: 'Acme',
          variant: 'Brown',
          size: '1 kg',
          package_type: 'bag',
        },
        quantity: 3,
        quantity_basis: 'package_count',
        direction: 'added',
        model_id: `sha256:${'a'.repeat(64)}`,
        policy_id: `sha256:${'b'.repeat(64)}`,
      },
      ...extra,
    }),
  }) as unknown as NextRequest;
}

describe('POST /api/agent/results semantic products', () => {
  it('returns an approved replay receipt after the camera moved to another Helper', async () => {
    const receipt = { outcome: 'approved', applied_quantity: 3 };
    const { insertChain, roomChain, zoneChain, replayChain } = wireFromMock({
      replay: { id: RESULT_ID, status: 'approved' },
      gatedStatus: 'approved',
      gatedSummary: { receipt },
    });
    loadOwnedAgentCameraMock.mockResolvedValue({
      ok: false,
      status: 404,
      code: 'camera_not_found',
      message: 'Camera not found',
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: { result_id: RESULT_ID, status: 'approved', applied: true, receipt },
    });
    expect(replayChain.eq.mock.calls).toEqual([
      ['agent_request_id', 'semantic-event-1'],
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
      ['camera_id', CAM_ID],
    ]);
    expect(loadOwnedAgentCameraMock).not.toHaveBeenCalled();
    expect(loadCameraPlanAccess).not.toHaveBeenCalled();
    expect(roomChain.select).not.toHaveBeenCalled();
    expect(zoneChain.select).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: RESULT_ID,
    });
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(0);
  });

  it('returns a needs-review replay under a lapsed plan without another notification', async () => {
    const { insertChain } = wireFromMock({
      replay: { id: RESULT_ID, status: 'needs_review' },
      gatedStatus: 'needs_review',
      openCount: 1,
    });
    vi.mocked(loadCameraPlanAccess).mockResolvedValue({
      allowed: false,
      capacity: 0,
      trialEndsAt: null,
      allocated: 1,
      message: 'Choose Pro in Settings > Billing.',
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { result_id: RESULT_ID, status: 'needs_review', applied: false },
    });
    expect(loadOwnedAgentCameraMock).not.toHaveBeenCalled();
    expect(loadCameraPlanAccess).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: RESULT_ID,
    });
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(0);
  });

  it('keeps the plan gate on a pending replay without checking current camera ownership', async () => {
    const { insertChain, roomChain } = wireFromMock({
      replay: { id: RESULT_ID, status: 'pending' },
    });
    vi.mocked(loadCameraPlanAccess).mockResolvedValue({
      allowed: false,
      capacity: 0,
      trialEndsAt: null,
      allocated: 1,
      message: 'Choose Pro in Settings > Billing.',
    });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('plan_required');
    expect(loadOwnedAgentCameraMock).not.toHaveBeenCalled();
    expect(loadCameraPlanAccess).toHaveBeenCalledExactlyOnceWith(expect.anything(), ORG_ID);
    expect(roomChain.select).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('finishes a pending replay after camera reassignment when the plan permits it', async () => {
    const { insertChain, roomChain, zoneChain } = wireFromMock({
      replay: { id: RESULT_ID, status: 'pending' },
    });
    loadOwnedAgentCameraMock.mockResolvedValue({
      ok: false,
      status: 404,
      code: 'camera_not_found',
      message: 'Camera not found',
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { result_id: RESULT_ID, status: 'approved', applied: true },
    });
    expect(loadOwnedAgentCameraMock).not.toHaveBeenCalled();
    expect(loadCameraPlanAccess).toHaveBeenCalledExactlyOnceWith(expect.anything(), ORG_ID);
    expect(roomChain.select).not.toHaveBeenCalled();
    expect(zoneChain.select).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: RESULT_ID,
    });
  });

  it.each(['agent_ref', 'organization_id', 'camera_id'] as const)(
    'does not replay a matching request ID belonging to another %s',
    async (differentScope) => {
      const storedRow: Record<string, unknown> = {
        id: RESULT_ID,
        status: 'approved',
        agent_request_id: 'semantic-event-1',
        organization_id: ORG_ID,
        agent_ref: AGENT_ID,
        camera_id: CAM_ID,
        [differentScope]: 'another-owner',
      };
      const { replayChain, insertChain, roomChain } = wireFromMock();
      replayChain.maybeSingle.mockImplementation(() =>
        Promise.resolve({
          data: replayChain.eq.mock.calls.every((call: unknown[]) => {
            const [column, value] = call;
            return typeof column === 'string' && storedRow[column] === value;
          })
            ? storedRow
            : null,
          error: null,
        }),
      );
      loadOwnedAgentCameraMock.mockResolvedValue({
        ok: false,
        status: 404,
        code: 'camera_not_found',
        message: 'Camera not found',
      });

      const response = await postResults(makeSemanticRequest());

      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('camera_not_found');
      expect(replayChain.eq.mock.calls).toEqual([
        ['agent_request_id', 'semantic-event-1'],
        ['organization_id', ORG_ID],
        ['agent_ref', AGENT_ID],
        ['camera_id', CAM_ID],
      ]);
      expect(loadOwnedAgentCameraMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ agentId: AGENT_ID, organizationId: ORG_ID }),
        CAM_ID,
      );
      expect(loadCameraPlanAccess).not.toHaveBeenCalled();
      expect(roomChain.select).not.toHaveBeenCalled();
      expect(insertChain._insert).not.toHaveBeenCalled();
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  it('fails a replay lookup error before ownership, plan, insert or gate work', async () => {
    const { insertChain } = wireFromMock({ replayError: { message: 'database unavailable' } });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(500);
    expect(loadOwnedAgentCameraMock).not.toHaveBeenCalled();
    expect(loadCameraPlanAccess).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('checks ownership then plan before capture context for a new result', async () => {
    const { insertChain, replayChain, roomChain, zoneChain } = wireFromMock();
    vi.mocked(loadCameraPlanAccess).mockResolvedValue({
      allowed: false,
      capacity: 0,
      trialEndsAt: null,
      allocated: 1,
      message: 'Choose Pro in Settings > Billing.',
    });

    const response = await postResults(makeSemanticRequest());

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('plan_required');
    expect(replayChain.maybeSingle).toHaveBeenCalledOnce();
    expect(loadOwnedAgentCameraMock).toHaveBeenCalledOnce();
    expect(loadCameraPlanAccess).toHaveBeenCalledOnce();
    expect(loadOwnedAgentCameraMock.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(loadCameraPlanAccess).mock.invocationCallOrder[0]!,
    );
    expect(roomChain.select).not.toHaveBeenCalled();
    expect(zoneChain.select).not.toHaveBeenCalled();
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('uses the canonical owned camera ID for a new result sent with an uppercase UUID', async () => {
    const { insertChain, replayChain, zoneChain } = wireFromMock();
    const requestedCameraId = CAM_ID.toUpperCase();
    rpcMock.mockResolvedValue({ data: null, error: null });

    const response = await postResults(makeSemanticRequest({ camera_id: requestedCameraId }));

    expect(response.status).toBe(200);
    expect(replayChain.eq).toHaveBeenCalledWith('camera_id', requestedCameraId);
    expect(loadOwnedAgentCameraMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentId: AGENT_ID, organizationId: ORG_ID }),
      requestedCameraId,
    );
    expect(zoneChain.eq).toHaveBeenCalledWith('camera_id', CAM_ID);
    expect(insertChain._insert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ camera_id: CAM_ID }),
    );
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: RESULT_ID,
    });
  });

  it('persists the selection and observed label through the same gate without inventing an item delta', async () => {
    const { insertChain } = wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const selection = {
      contract: 'room-catalog-v1',
      snapshot_id: `sha256:${'c'.repeat(64)}`,
      status: 'matched',
      inventory_item_id: '33333333-3333-4333-a333-333333333333',
    };
    const observed = { visible_text: 'Acme Rice Brown 1 kg', identity_readable: true };
    const response = await postResults(
      makeSemanticRequest({ catalog_selection: selection, observed_label: observed }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { status: 'needs_review', applied: false },
    });
    const inserted = insertChain._insert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(inserted.summary).toMatchObject({
      catalog_selection: selection,
      observed_label: observed,
      semantic: { quantity: 3, product: { name: 'Rice' } },
    });
    expect(inserted.deltas).toEqual([
      {
        class_name: 'Acme Rice Brown 1 kg',
        quantity: 3,
        quantity_basis: 'package_count',
        unit_name: 'bag',
      },
    ]);
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', { p_result: RESULT_ID });
  });

  it('refuses selection metadata without the observed label before insertion', async () => {
    const { insertChain } = wireFromMock();
    const response = await postResults(
      makeSemanticRequest({
        catalog_selection: {
          contract: 'room-catalog-v1',
          snapshot_id: `sha256:${'c'.repeat(64)}`,
          status: 'uncertain',
          inventory_item_id: null,
        },
      }),
    );
    expect(response.status).toBe(422);
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects new results when Stripe has removed camera access', async () => {
    const { insertChain } = wireFromMock();
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: false,
      trialEndsAt: null,
      capacity: 0,
      allocated: 1,
      message: 'Choose Pro in Settings > Billing.',
    });
    const response = await postResults(makeSemanticRequest());
    expect(response.status).toBe(403);
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it('uses the same atomic gate without claiming an embedding match', async () => {
    const { insertChain } = wireFromMock();
    rpcMock.mockResolvedValue({ data: null, error: null });
    const response = await postResults(makeSemanticRequest());
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', { p_result: RESULT_ID });
    const inserted = insertChain._insert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(inserted.catalog_version).toBeNull();
    expect(inserted.deltas).toEqual([
      {
        class_name: 'Acme Rice Brown 1 kg',
        quantity: 3,
        quantity_basis: 'package_count',
        unit_name: 'bag',
      },
    ]);
    expect(await response.json()).toMatchObject({ data: { status: 'approved', applied: true } });
  });

  it('reports unresolved policy as unapplied', async () => {
    wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const response = await postResults(makeSemanticRequest());
    expect(await response.json()).toMatchObject({
      data: { status: 'needs_review', applied: false },
    });
  });

  it('replays the stored event before checking a later room configuration', async () => {
    const { insertChain, roomChain } = wireFromMock({
      replay: { id: RESULT_ID, status: 'approved' },
      roomMissing: true,
    });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const response = await postResults(makeSemanticRequest());
    expect(response.status).toBe(200);
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(roomChain.select).not.toHaveBeenCalled();
  });

  it('refuses a new event after camera reassignment', async () => {
    const { insertChain } = wireFromMock({ roomCameraIds: [] });
    const response = await postResults(makeSemanticRequest());
    expect(response.status).toBe(409);
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/agent/results (text-only contract, PM-449)', () => {
  it('returns 401 when no Bearer token is provided', async () => {
    fromMock.mockImplementation(() => maybeSingleChain({ data: AUTHED_AGENT_ROW, error: null }));
    const res = await postResults(makeResultsReq({ token: '' }));
    expect(res.status).toBe(401);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('stays enabled while new-camera rollout is disabled and drains a durable result', async () => {
    // The rollout policy gates NEW pairings, never the durable result queue —
    // a paired helper must always be able to deliver what it already captured.
    wireFromMock();
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', { p_result: RESULT_ID });
  });

  it('keeps a legacy catalog-matched take as one review question without stock deltas', async () => {
    const { insertChain } = wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(
      makeResultsReq({
        body: { change: { item_name: 'Soap', quantity: 2, direction: 'taken', confidence: 0.97 } },
      }),
    );
    expect(res.status).toBe(200);
    // The answer says what the gate did (PM-497 A2): the question waits for review
    // and carries no stock delta. The Helper reads neither field; 200 is the receipt.
    expect(await res.json()).toEqual({
      ok: true,
      data: { result_id: RESULT_ID, applied: false, status: 'needs_review' },
    });

    const inserted = insertChain._insert.mock.calls[0]![0] as {
      summary: Record<string, unknown>;
      deltas: unknown[];
      thumbnail_path: null;
      source_room_id: string;
      source_monitoring_box: typeof MONITORING_BOX;
      monitoring_config_revision: string;
      catalog_version: null;
      catalog_model: null;
      catalog_policy_id: null;
      detections: unknown[];
    };
    expect(inserted.summary).toMatchObject({
      event_type: 'unresolved_activity',
      contract: 'text-v1',
      subject: 'Soap',
      review: { item_name: 'Soap', quantity: 2, direction: 'taken' },
      display_text: 'Something changed on this shelf and the camera needs one quick answer.',
    });
    expect(inserted.deltas).toEqual(routeAgentResult(inserted.summary, []).deltas);
    expect(inserted.deltas).toEqual([
      expect.objectContaining({ quantity: 0, inventory_delta_direction: 'none' }),
    ]);
    // Text-only: no imagery fields, no detections payload, room from capture.
    expect(inserted.thumbnail_path).toBeNull();
    expect(inserted.detections).toEqual([]);
    expect(inserted.source_room_id).toBe(ROOM_ID);
    expect(inserted.source_monitoring_box).toEqual(MONITORING_BOX);
    expect(inserted.monitoring_config_revision).toBe(CONFIG_REVISION);
    expect(inserted.catalog_version).toBeNull();
    expect(inserted.catalog_model).toBeNull();
    expect(inserted.catalog_policy_id).toBeNull();
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: RESULT_ID,
    });
    expect(loggerWarnMock).toHaveBeenCalledExactlyOnceWith(
      'agent result named a retired product catalog; kept as a review question',
      { organization_id: ORG_ID, camera_id: CAM_ID },
    );
    expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain(CATALOG_VERSION);
  });

  it('persists the local evidence COUNT and nothing more (PM-475)', async () => {
    const { insertChain } = wireFromMock();
    rpcMock.mockResolvedValue({ data: null, error: null });

    await postResults(makeResultsReq({ body: { evidence: { pairs: 3 } } }));
    const inserted = insertChain._insert.mock.calls[0]![0] as Record<string, unknown>;
    expect(inserted.local_evidence_pairs).toBe(3);
    // Text-only stays text-only: the imagery columns remain empty.
    expect(inserted.thumbnail_path).toBeNull();
    expect(inserted.thumbnail_url).toBeNull();
  });

  it('a result with no stored evidence records a zero count (PM-475)', async () => {
    const { insertChain } = wireFromMock();
    rpcMock.mockResolvedValue({ data: null, error: null });

    await postResults(makeResultsReq());
    const inserted = insertChain._insert.mock.calls[0]![0] as Record<string, unknown>;
    expect(inserted.local_evidence_pairs).toBe(0);
  });

  it('keeps an added item as a review hint without a positive stock delta', async () => {
    const { insertChain } = wireFromMock();
    rpcMock.mockResolvedValue({ data: null, error: null });

    await postResults(
      makeResultsReq({
        body: { change: { item_name: 'Gauze', quantity: 3, direction: 'added', confidence: 0.9 } },
      }),
    );
    const inserted = insertChain._insert.mock.calls[0]![0] as {
      summary: Record<string, unknown>;
      deltas: { quantity: number; inventory_delta_direction: string }[];
    };
    expect(inserted.summary.review).toEqual({
      item_name: 'Gauze',
      quantity: 3,
      direction: 'added',
      source: 'matcher',
    });
    expect(inserted.deltas).toEqual(routeAgentResult(inserted.summary, []).deltas);
  });

  it('accepts results from a second camera assigned to the same capture room', async () => {
    const { insertChain, zoneChain } = wireFromMock({ roomCameraIds: [SECOND_CAM_ID, CAM_ID] });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const response = await postResults(makeResultsReq());
    expect(response.status).toBe(200);
    expect(insertChain._insert).toHaveBeenCalledWith(
      expect.objectContaining({
        camera_id: CAM_ID,
        source_room_id: ROOM_ID,
      }),
    );
    expect(zoneChain.eq).toHaveBeenCalledWith('camera_id', CAM_ID);
  });

  it('rejects before insert when the camera has moved rooms', async () => {
    // A queued fact from the old room is stale input, not a question a person
    // should approve against the new room.
    const { insertChain } = wireFromMock({ roomCameraIds: [SECOND_CAM_ID] });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('monitoring_config_changed');
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a queued result captured under an older monitoring box before insert', async () => {
    const { insertChain } = wireFromMock({
      monitoringBox: { x: 0.2, y: 0.2, width: 0.4, height: 0.25 },
    });

    const res = await postResults(makeResultsReq());

    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('monitoring_config_changed');
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a late FIFO movement after starting stock changes the capture epoch', async () => {
    const { insertChain } = wireFromMock({ captureEpoch: '11111111-2222-4333-a444-555555555555' });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('monitoring_config_changed');
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a result when the current monitoring area was cleared', async () => {
    const { insertChain } = wireFromMock({ monitoringAreaMissing: true });

    const res = await postResults(makeResultsReq());

    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('monitoring_config_changed');
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('finishes an exact idempotent replay even after the target revisions move', async () => {
    const { insertChain, roomChain, zoneChain } = wireFromMock({
      replay: { id: 'res-existing', status: 'pending' },
      gatedStatus: 'needs_review',
      openCount: 1,
      monitoringBox: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(makeResultsReq());

    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toMatchObject({
      data: { result_id: 'res-existing', applied: false, status: 'needs_review' },
    });
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(roomChain.select).not.toHaveBeenCalled();
    expect(zoneChain.select).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', {
      p_result: 'res-existing',
    });
    expect(notifyOrgNeedsReviewMock).toHaveBeenCalledWith(ORG_ID, 1);
  });

  it('rejects a capture room that does not exist in this workspace', async () => {
    wireFromMock({ roomMissing: true });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_unknown');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('preserves an unidentified grab as one review decision with a plain-language note', async () => {
    const { insertChain } = wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(
      makeResultsReq({
        body: {
          outcome: 'unidentified_grab',
          change: undefined,
          review: { item_name: 'Gauze', quantity: 1 },
          note: 'Someone took something and the camera could not tell two similar products apart.',
        },
      }),
    );
    expect(res.status).toBe(200);

    const inserted = insertChain._insert.mock.calls[0]![0] as {
      summary: Record<string, unknown>;
      deltas: { quantity: number; inventory_delta_direction?: string }[];
      catalog_version: null;
      catalog_model: null;
      catalog_policy_id: null;
    };
    expect(inserted.catalog_version).toBeNull();
    expect(inserted.catalog_model).toBeNull();
    expect(inserted.catalog_policy_id).toBeNull();
    expect(inserted.summary.event_type).toBe('unresolved_activity');
    expect(inserted.summary.display_text).toMatch(/two similar products/);
    expect(inserted.summary.review).toEqual({
      item_name: 'Gauze',
      quantity: 1,
      direction: null,
      source: 'camera',
    });
    // The shared routing policy adds its zero sentinel so the DB gate keeps
    // the exception reviewable instead of auto-approving an empty array.
    expect(inserted.deltas).toHaveLength(1);
    expect(inserted.deltas[0]!.quantity).toBe(0);
    expect(inserted.deltas[0]!.inventory_delta_direction).toBe('none');
  });

  it('retains a new-product exception without claiming a calibrated catalog or changing stock', async () => {
    const { insertChain } = wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(
      makeResultsReq({
        body: {
          outcome: 'unidentified_grab',
          change: undefined,
          catalog_version: undefined,
          note: 'The product label could not be read.',
        },
      }),
    );
    expect(res.status).toBe(200);
    const inserted = insertChain._insert.mock.calls[0]![0] as {
      catalog_version: null;
      catalog_model: null;
      catalog_policy_id: null;
      deltas: { quantity: number; inventory_delta_direction: string }[];
    };
    expect(inserted.catalog_version).toBeNull();
    expect(inserted.catalog_model).toBeNull();
    expect(inserted.catalog_policy_id).toBeNull();
    expect(inserted.deltas).toEqual([
      expect.objectContaining({ quantity: 0, inventory_delta_direction: 'none' }),
    ]);
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', { p_result: RESULT_ID });
  });

  it('refuses a confident change that names no catalog before any lookup, insert or gate', async () => {
    const { insertChain } = wireFromMock();

    const res = await postResults(makeResultsReq({ body: { catalog_version: undefined } }));

    expect(res.status).toBe(422);
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('accepts catalog-free unresolved activity without a retired-catalog warning', async () => {
    const { insertChain } = wireFromMock({ gatedStatus: 'needs_review' });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(
      makeResultsReq({
        body: {
          outcome: 'unidentified_grab',
          change: undefined,
          catalog_version: undefined,
          note: 'A shelf action could not be identified reliably. Inventory was not changed.',
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(insertChain._insert).toHaveBeenCalledOnce();
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it('rejects the retired crop-era shape outright', async () => {
    // Pre-0.2.0 helpers post detections/summary/deltas/thumbnail_path. Those
    // observations come from the deleted image pipeline; they are refused, and
    // the helper treats the 422 as permanent and discards them.
    wireFromMock();
    const res = await postResults(
      makeResultsReq({
        body: {
          room_id: undefined,
          outcome: undefined,
          change: undefined,
          workflow_id: 'wf-test',
          detections: [{ label: 'apple', confidence: 0.95 }],
          summary: { count: 1 },
          deltas: [{ quantity: 2, confidence: 0.9 }],
          thumbnail_path: 'org/o-1/cam/frame.jpg',
        },
      }),
    );
    expect(res.status).toBe(422);
    // Auth reads the agents table before parsing; nothing else may be touched.
    expect(fromMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['agents']);
  });

  it('refuses any smuggled image field — the contract can only carry text', async () => {
    wireFromMock();
    for (const body of [
      { image_b64: 'x'.repeat(200) },
      {
        change: {
          item_name: 'Gauze',
          quantity: 1,
          direction: 'taken',
          confidence: 0.9,
          before_jpeg_b64: 'x'.repeat(200),
        },
      },
    ]) {
      fromMock.mockReset();
      wireFromMock();
      const res = await postResults(makeResultsReq({ body }));
      expect(res.status).toBe(422);
      // Auth reads the agents table before parsing; nothing else may be touched.
      expect(fromMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['agents']);
    }
  });

  it('dedupes a re-delivered result (23505 on agent_request_id) without a new row', async () => {
    const agentAuthChain = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const insertConflict = insertSingleChain({
      data: null,
      error: { code: '23505', message: 'duplicate key' },
    });
    const existingChain = maybeSingleChain({
      data: { id: 'res-existing', status: 'needs_review' },
      error: null,
    });
    const roomChain = maybeSingleChain({
      data: { id: ROOM_ID, cameras: [{ id: CAM_ID }] },
      error: null,
    });
    const zoneChain = maybeSingleChain({
      data: { bounding_box: MONITORING_BOX, created_at: '2026-09-01T00:00:00.000Z' },
      error: null,
    });
    let inferenceCallCount = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'rooms') return roomChain;
      if (table === 'zones') return zoneChain;
      if (table === 'agents') return agentAuthChain;
      inferenceCallCount += 1;
      // 1st = empty replay preflight; 2nd = failed insert; 3rd = existing-row
      // re-select after the concurrent unique conflict; 4th = post-gate read.
      if (inferenceCallCount === 1) return maybeSingleChain({ data: null, error: null });
      if (inferenceCallCount === 2) return insertConflict;
      if (inferenceCallCount === 3) return existingChain;
      return statusReadChain('needs_review');
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { result_id: string } };
    expect(body.data.result_id).toBe('res-existing');
    // Idempotent re-gate on the EXISTING row, no double-apply…
    expect(rpcMock).toHaveBeenCalledWith('apply_inference_result', { p_result: 'res-existing' });
    // …and no re-notify: the row was already needs_review before this delivery.
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(0);
    expect(alertNewReviewCardMock).not.toHaveBeenCalled();
  });

  it('schedules the review alert after the response when a fresh result lands in needs_review', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCount: 1 });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    // Nothing ran while the response was being built: the ingest is never held.
    expect(alertNewReviewCardMock).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);
    await afterTasks[0]!();
    // The push's card count travels with it, so the queue is not read twice.
    expect(alertNewReviewCardMock).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG_ID,
      resultId: RESULT_ID,
      cardCount: 1,
    });
  });

  it('gates a stored pending replay and announces its review card exactly once', async () => {
    const { insertChain } = wireFromMock({
      replay: { id: 'res-pending', status: 'pending' },
      gatedStatus: 'needs_review',
      openCount: 2,
    });
    rpcMock.mockResolvedValue({ data: null, error: null });

    const response = await postResults(makeResultsReq());

    expect(response.status).toBe(200);
    expect((await response.json()) as unknown).toEqual({
      ok: true,
      data: { result_id: 'res-pending', applied: false, status: 'needs_review' },
    });
    expect(insertChain._insert).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('apply_inference_result', {
      p_result: 'res-pending',
    });
    // Replay lookup, post-gate read, and one shared open-count read.
    expect(
      fromMock.mock.calls.filter((call: unknown[]) => call[0] === 'inference_results'),
    ).toHaveLength(3);
    expect(notifyOrgNeedsReviewMock).toHaveBeenCalledExactlyOnceWith(ORG_ID, 2);
    expect(alertNewReviewCardMock).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);
    await afterTasks[0]!();
    expect(alertNewReviewCardMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      organizationId: ORG_ID,
      resultId: 'res-pending',
      cardCount: 2,
    });
  });

  it('reads the open-review count once for both the push and the review alert', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCount: 3 });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    await afterTasks[0]!();
    // Replay preflight, insert, post-gate status, then the one count read.
    expect(fromMock.mock.calls.filter((c: unknown[]) => c[0] === 'inference_results')).toHaveLength(
      4,
    );
    expect(notifyOrgNeedsReviewMock).toHaveBeenCalledWith(ORG_ID, 3);
    expect(alertNewReviewCardMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cardCount: 3 }),
    );
  });

  it('still schedules the review alert, to count for itself, when the count read fails', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCountFails: true });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'needs-review push dispatch failed',
      expect.objectContaining({ result_id: RESULT_ID }),
    );
    expect(afterTasks).toHaveLength(1);
    await afterTasks[0]!();
    expect(alertNewReviewCardMock).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG_ID,
      resultId: RESULT_ID,
    });
  });

  it('passes the count on when only the push itself fails', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCount: 2 });
    rpcMock.mockResolvedValue({ data: null, error: null });
    notifyOrgNeedsReviewMock.mockRejectedValue(new Error('apns down'));
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    await afterTasks[0]!();
    expect(alertNewReviewCardMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cardCount: 2 }),
    );
  });

  it('schedules no review alert when every delta auto-applies (status approved)', async () => {
    wireFromMock({ gatedStatus: 'approved' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(afterTasks).toHaveLength(0);
  });

  it('schedules no second review alert for a replay of an already-filed card', async () => {
    wireFromMock({
      replay: { id: 'res-existing', status: 'needs_review' },
      gatedStatus: 'needs_review',
      openCount: 1,
    });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(afterTasks).toHaveLength(0);
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
  });

  it('pushes the org open-review count when a fresh result lands in needs_review', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCount: 3 });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(notifyOrgNeedsReviewMock).toHaveBeenCalledWith(ORG_ID, 3);
  });

  it('does NOT push when every delta auto-applies (status approved)', async () => {
    wireFromMock({ gatedStatus: 'approved' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(notifyOrgNeedsReviewMock).not.toHaveBeenCalled();
  });

  it('still returns 200 when the needs-review push throws (best-effort)', async () => {
    wireFromMock({ gatedStatus: 'needs_review', openCount: 1 });
    rpcMock.mockResolvedValue({ data: null, error: null });
    notifyOrgNeedsReviewMock.mockRejectedValue(new Error('apns down'));
    const res = await postResults(makeResultsReq());
    expect(res.status).toBe(200);
    expect(loggerWarnMock).toHaveBeenCalled();
  });

  it('rejects an oversized result body before any lookup', async () => {
    wireFromMock();
    const res = await postResults(makeResultsReq({ body: { note: 'x'.repeat(20_000) } }));
    expect([413, 422]).toContain(res.status);
    // Auth reads the agents table before parsing; nothing else may be touched.
    expect(fromMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['agents']);
  });

  it('returns 422 when camera_id is missing from the body', async () => {
    wireFromMock();
    const res = await postResults(makeResultsReq({ body: { camera_id: undefined } }));
    expect(res.status).toBe(422);
  });
});

describe('textResultIngestSchema (the contract itself)', () => {
  const base = {
    camera_id: '11111111-1111-4111-a111-111111111111',
    agent_request_id: 'request-id-123456',
    captured_at: '2026-08-31T14:02:00+00:00',
    room_id: '22222222-2222-4222-a222-222222222222',
    config_revision: 'monitoring-v1:test',
    catalog_version: 'catalog-v1',
  };

  it('requires change exactly when the outcome is a confident change', () => {
    expect(textResultIngestSchema.safeParse({ ...base, outcome: 'confident_change' }).success).toBe(
      false,
    );
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        outcome: 'unidentified_grab',
        change: { item_name: 'Gauze', quantity: 1, direction: 'taken', confidence: 0.5 },
      }).success,
    ).toBe(false);
    expect(
      textResultIngestSchema.safeParse({ ...base, outcome: 'unidentified_grab' }).success,
    ).toBe(true);
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        outcome: 'unidentified_grab',
        review: { item_name: 'Gauze', quantity: 1 },
      }).success,
    ).toBe(true);
  });

  it('quantities are positive integers with a hard ceiling — direction carries the sign', () => {
    const change = (quantity: number) => ({
      ...base,
      outcome: 'confident_change',
      change: { item_name: 'Gauze', quantity, direction: 'taken', confidence: 0.5 },
    });
    expect(textResultIngestSchema.safeParse(change(0)).success).toBe(false);
    expect(textResultIngestSchema.safeParse(change(-2)).success).toBe(false);
    expect(textResultIngestSchema.safeParse(change(2.5)).success).toBe(false);
    expect(textResultIngestSchema.safeParse(change(10_000_000)).success).toBe(false);
    expect(textResultIngestSchema.safeParse(change(3)).success).toBe(true);
  });

  it('there is no third outcome — a quiet check has no shape on this wire', () => {
    expect(textResultIngestSchema.safeParse({ ...base, outcome: 'no_change' }).success).toBe(false);
  });

  it('local evidence travels as a bounded COUNT only (PM-475)', () => {
    const grab = (evidence: unknown) => ({
      ...base,
      outcome: 'unidentified_grab',
      ...(evidence === undefined ? {} : { evidence }),
    });
    expect(textResultIngestSchema.safeParse(grab(undefined)).success).toBe(true);
    expect(textResultIngestSchema.safeParse(grab({ pairs: 1 })).success).toBe(true);
    expect(textResultIngestSchema.safeParse(grab({ pairs: 4 })).success).toBe(true);
    // Zero pairs means the field is simply absent — never sent as 0.
    expect(textResultIngestSchema.safeParse(grab({ pairs: 0 })).success).toBe(false);
    expect(textResultIngestSchema.safeParse(grab({ pairs: 5 })).success).toBe(false);
    expect(textResultIngestSchema.safeParse(grab({ pairs: 1.5 })).success).toBe(false);
    // Strict at every level: the wire stays incapable of carrying imagery.
    expect(textResultIngestSchema.safeParse(grab({ pairs: 1, image_base64: 'x' })).success).toBe(
      false,
    );
  });

  it('unknown keys are refused at every level — an image field cannot ride along', () => {
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        outcome: 'unidentified_grab',
        thumbnail_path: 'org/o-1/cam/frame.jpg',
      }).success,
    ).toBe(false);
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        outcome: 'confident_change',
        change: {
          item_name: 'Gauze',
          quantity: 1,
          direction: 'taken',
          confidence: 0.5,
          after_jpeg_b64: 'zzzz',
        },
      }).success,
    ).toBe(false);
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        outcome: 'unidentified_grab',
        review: { quantity: 1, frame_path: 'local.jpg' },
      }).success,
    ).toBe(false);
  });

  it('requires the monitoring-target revision on every result', () => {
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        config_revision: undefined,
        outcome: 'unidentified_grab',
      }).success,
    ).toBe(false);
  });

  it('allows catalog-free unresolved activity but requires it for a confident embedding change', () => {
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        catalog_version: undefined,
        outcome: 'unidentified_grab',
      }).success,
    ).toBe(true);
    expect(
      textResultIngestSchema.safeParse({
        ...base,
        catalog_version: undefined,
        outcome: 'confident_change',
        change: { item_name: 'Rice', quantity: 1, direction: 'added', confidence: 1 },
      }).success,
    ).toBe(false);
  });
});

describe('POST /api/agent/heartbeat', () => {
  beforeEach(() => {
    rpcMock.mockResolvedValue({
      data: { cameras_recorded: 0, lifecycle_recorded: false },
      error: null,
    });
  });
  it('keeps zero-byte heartbeats compatible with older helpers', async () => {
    const { agentUpdateChain } = wireFromMock();
    const req = new Request('http://test/api/agent/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    }) as unknown as NextRequest;

    const res = await postHeartbeat(req);

    expect(res.status).toBe(200);
    expect(agentUpdateChain._update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'online' }),
    );
  });

  it('updates last_heartbeat_at and returns 200', async () => {
    const { agentUpdateChain } = wireFromMock();

    const req = makeHeartbeatReq();
    const res = await postHeartbeat(req);
    const json = (await res.json()) as { ok: boolean; data: { heartbeat: string } };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.heartbeat).toBe('recorded');

    // The update chain should have been called with the correct agent id
    expect(agentUpdateChain._eq).toHaveBeenCalledWith('id', AGENT_ID);
  });

  it('reclaims locally configured cameras from a revoked helper after re-pairing', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const revokedAgents = selectEqChain({
      data: [{ id: 'revoked-agent' }],
      error: null,
    });
    const cameraUpdate = updateFilteredChain({ data: null, error: null });
    let agentCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        if (agentCalls === 1) return agentAuth;
        if (agentCalls === 2) return agentUpdate;
        return revokedAgents;
      }
      if (table === 'cameras') return cameraUpdate;
      throw new Error(`Unexpected table: ${table}`);
    });

    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          agent_version: '0.1.23',
          status: 'online',
          camera_ids: [CAM_ID],
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(revokedAgents.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['status', 'revoked'],
    ]);
    expect(cameraUpdate.update).toHaveBeenCalledWith({ agent_ref: AGENT_ID });
    expect(cameraUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['connection_type', 'rtsp'],
    ]);
    expect(cameraUpdate.in.mock.calls).toEqual([
      ['id', [CAM_ID]],
      ['agent_ref', ['revoked-agent']],
    ]);
  });

  it('refreshes camera liveness only for cameras backed by recent real frames', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const cameraUpdate = updateFilteredChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({ data: null, error: null });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        return agentCalls === 1 ? agentAuth : agentUpdate;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        return cameraCalls === 1 ? claimUpdate : cameraUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          status: 'online',
          active_camera_ids: [CAM_ID],
        },
      }),
    );

    expect(res.status).toBe(200);
    // The claim runs first (see the stale-claim test for its filters) and the
    // liveness stamp is scoped to cameras this identity now owns.
    expect(claimUpdate.update).toHaveBeenCalledWith({ agent_ref: AGENT_ID });
    const payload = cameraUpdate.update.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(typeof payload.last_seen_at).toBe('string');
    expect(cameraUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
      ['connection_type', 'rtsp'],
      ['status', 'active'],
    ]);
    expect(cameraUpdate.in).toHaveBeenCalledWith('id', [CAM_ID]);
  });

  it('claims a stale camera only with real-frame proof, before stamping liveness', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({ data: null, error: null });
    const livenessUpdate = updateFilteredChain({ data: null, error: null });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        return agentCalls === 1 ? agentAuth : agentUpdate;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        return cameraCalls === 1 ? claimUpdate : livenessUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const before = Date.now();
    const res = await postHeartbeat(
      makeHeartbeatReq({ body: { active_camera_ids: [CAM_ID, CAM_ID] } }),
    );

    expect(res.status).toBe(200);
    // Ownership moves only for cameras the caller proved a frame from, and
    // only when nobody has seen a frame inside the stale window. No agent_ref
    // filter: a watching owner is protected by its fresh last_seen_at, not by
    // identity, so a silent owner (old helper, dark camera) can be displaced.
    expect(claimUpdate.update).toHaveBeenCalledWith({ agent_ref: AGENT_ID });
    expect(claimUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['connection_type', 'rtsp'],
      ['status', 'active'],
    ]);
    expect(claimUpdate.in.mock.calls).toEqual([['id', [CAM_ID]]]);
    const orFilter = claimUpdate.or.mock.calls[0]?.[0] as string;
    const match = /^last_seen_at\.is\.null,last_seen_at\.lt\.(.+)$/.exec(orFilter);
    expect(match).not.toBeNull();
    const cutoff = Date.parse(match![1]!);
    // Cutoff is exactly the stale window behind the heartbeat timestamp.
    expect(before - cutoff).toBeGreaterThanOrEqual(15 * 60_000 - 1_000);
    expect(before - cutoff).toBeLessThanOrEqual(15 * 60_000 + 5_000);
    // The stamp that seals the claim follows in the same heartbeat.
    // Two writes, followed by the separate best-effort pause read.
    expect(cameraCalls).toBe(3);
    expect(livenessUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
      ['connection_type', 'rtsp'],
      ['status', 'active'],
    ]);
  });

  it('deduplicates configured and active camera ids before database updates', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const revokedAgents = selectEqChain({
      data: [{ id: 'revoked-agent' }],
      error: null,
    });
    const relinkUpdate = updateFilteredChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({ data: null, error: null });
    const livenessUpdate = updateFilteredChain({ data: null, error: null });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        if (agentCalls === 1) return agentAuth;
        if (agentCalls === 2) return agentUpdate;
        return revokedAgents;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        // Order is load-bearing: revoked relink, stale claim, then liveness.
        if (cameraCalls === 1) return relinkUpdate;
        if (cameraCalls === 2) return claimUpdate;
        return livenessUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          active_camera_ids: [CAM_ID, CAM_ID, SECOND_CAM_ID, SECOND_CAM_ID],
          camera_ids: [SECOND_CAM_ID, CAM_ID, SECOND_CAM_ID, CAM_ID],
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(relinkUpdate.in).toHaveBeenCalledWith('id', [SECOND_CAM_ID, CAM_ID]);
    expect(claimUpdate.in).toHaveBeenCalledWith('id', [CAM_ID, SECOND_CAM_ID]);
    expect(livenessUpdate.in).toHaveBeenCalledWith('id', [CAM_ID, SECOND_CAM_ID]);
  });

  it('returns 500 when refreshing camera liveness fails', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({ data: null, error: null });
    const livenessUpdate = updateFilteredChain({
      data: null,
      error: { message: 'camera liveness write failed' },
    });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        return agentCalls === 1 ? agentAuth : agentUpdate;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        return cameraCalls === 1 ? claimUpdate : livenessUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await postHeartbeat(
      makeHeartbeatReq({ body: { active_camera_ids: [CAM_ID] } }),
    );

    expect(response.status).toBe(500);
    expect(livenessUpdate.in).toHaveBeenCalledWith('id', [CAM_ID]);
  });

  it('returns 500 when the stale-camera claim fails, before any liveness stamp', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({
      data: null,
      error: { message: 'camera claim write failed' },
    });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        return agentCalls === 1 ? agentAuth : agentUpdate;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        return claimUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await postHeartbeat(
      makeHeartbeatReq({ body: { active_camera_ids: [CAM_ID] } }),
    );

    expect(response.status).toBe(500);
    expect(cameraCalls).toBe(1);
  });

  it('does not touch cameras when no revoked helper identities exist', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const revokedAgents = selectEqChain({ data: [], error: null });
    let agentCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        if (agentCalls === 1) return agentAuth;
        if (agentCalls === 2) return agentUpdate;
        return revokedAgents;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await postHeartbeat(makeHeartbeatReq({ body: { camera_ids: [CAM_ID] } }));

    expect(response.status).toBe(200);
    expect(revokedAgents.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['status', 'revoked'],
    ]);
    expect(fromMock).not.toHaveBeenCalledWith('cameras');
  });

  it('refreshes real-frame liveness and relinks revoked cameras in one heartbeat', async () => {
    const agentAuth = maybeSingleChain({
      data: AUTHED_AGENT_ROW,
      error: null,
    });
    const agentUpdate = updateEqChain({ data: null, error: null });
    const revokedAgents = selectEqChain({
      data: [{ id: 'revoked-agent-a' }, { id: 'revoked-agent-b' }],
      error: null,
    });
    const relinkUpdate = updateFilteredChain({ data: null, error: null });
    const claimUpdate = updateFilteredChain({ data: null, error: null });
    const livenessUpdate = updateFilteredChain({ data: null, error: null });
    let agentCalls = 0;
    let cameraCalls = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') {
        agentCalls += 1;
        if (agentCalls === 1) return agentAuth;
        if (agentCalls === 2) return agentUpdate;
        return revokedAgents;
      }
      if (table === 'cameras') {
        cameraCalls += 1;
        if (cameraCalls === 1) return relinkUpdate;
        if (cameraCalls === 2) return claimUpdate;
        return livenessUpdate;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          active_camera_ids: [CAM_ID],
          camera_ids: [CAM_ID, SECOND_CAM_ID],
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(claimUpdate.in).toHaveBeenCalledWith('id', [CAM_ID]);
    const livenessPayload = livenessUpdate.update.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(typeof livenessPayload.last_seen_at).toBe('string');
    expect(livenessUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
      ['connection_type', 'rtsp'],
      ['status', 'active'],
    ]);
    expect(livenessUpdate.in).toHaveBeenCalledWith('id', [CAM_ID]);
    expect(relinkUpdate.update).toHaveBeenCalledWith({ agent_ref: AGENT_ID });
    expect(relinkUpdate.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['connection_type', 'rtsp'],
    ]);
    expect(relinkUpdate.in.mock.calls).toEqual([
      ['id', [CAM_ID, SECOND_CAM_ID]],
      ['agent_ref', ['revoked-agent-a', 'revoked-agent-b']],
    ]);
  });

  it('logs one structured warning for newly reported local result loss', async () => {
    const { agentUpdateChain } = wireFromMock();
    const req = makeHeartbeatReq({
      body: {
        agent_version: '1.2.3',
        status: 'online',
        dropped_results_total: 12,
        dropped_results_since_report: 3,
      },
    });

    const res = await postHeartbeat(req);

    expect(res.status).toBe(200);
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith('agent offline buffer dropped results', {
      agent_id: AGENT_ID,
      dropped_results_total: 12,
      dropped_results_since_report: 3,
    });
    const updatePayload = agentUpdateChain._update.mock.calls[0]?.[0];
    expect(updatePayload).toMatchObject({
      status: 'online',
      agent_version: '1.2.3',
    });
    expect(typeof updatePayload?.last_heartbeat_at).toBe('string');
    expect(updatePayload).not.toHaveProperty('dropped_results_total');
    expect(updatePayload).not.toHaveProperty('dropped_results_since_report');
  });

  it('rejects negative drop counts', async () => {
    wireFromMock();
    const req = makeHeartbeatReq({
      body: {
        status: 'online',
        dropped_results_total: -1,
        dropped_results_since_report: -1,
      },
    });

    const res = await postHeartbeat(req);

    expect(res.status).toBe(422);
    expect(loggerWarnMock).not.toHaveBeenCalledWith(
      'agent offline buffer dropped results',
      expect.anything(),
    );
  });

  it('accepts an older heartbeat without loss counters and adds no warning', async () => {
    const { agentUpdateChain } = wireFromMock();
    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          agent_version: '0.3.5',
          status: 'online',
          dropped_results_total: 0,
          dropped_results_since_report: 0,
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(agentUpdateChain._update).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it('logs newly reported silent losses and question causes and stores them hourly', async () => {
    const { agentUpdateChain, healthChain } = wireFromMock();
    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          agent_version: '0.3.6',
          status: 'online',
          silent_losses: {
            held_to_lens: { since_report: 1, total: 4 },
            empty_reply: { since_report: 0, total: 2 },
            results_rejected_4xx: { since_report: 0, total: 0 },
          },
          questions_by_cause: {
            read_failed: { since_report: 2, total: 3 },
            queue_full: { since_report: 0, total: 0 },
          },
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(loggerWarnMock).toHaveBeenCalledTimes(2);
    expect(loggerWarnMock).toHaveBeenCalledWith('agent camera silent losses', {
      agent_id: AGENT_ID,
      organization_id: ORG_ID,
      silent_losses: { held_to_lens: { since_report: 1, total: 4 } },
    });
    expect(loggerWarnMock).toHaveBeenCalledWith('agent camera questions by cause', {
      agent_id: AGENT_ID,
      organization_id: ORG_ID,
      questions_by_cause: { read_failed: { since_report: 2, total: 3 } },
    });
    const updatePayload = agentUpdateChain._update.mock.calls[0]?.[0];
    expect(updatePayload).not.toHaveProperty('silent_losses');
    expect(updatePayload).not.toHaveProperty('questions_by_cause');
    expect(rpcMock).toHaveBeenCalledWith(
      'record_agent_health',
      expect.objectContaining({
        p_agent_id: AGENT_ID,
        p_organization_id: ORG_ID,
        p_agent_counters: { heartbeats: 1, loss_held_to_lens: 1, question_read_failed: 2 },
      }),
    );
    // The Helper's health row holds current state only.
    const healthRow = healthChain.upsert.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(healthRow).toMatchObject({ agent_id: AGENT_ID, organization_id: ORG_ID });
    expect(healthRow).not.toHaveProperty('silent_losses');
    expect(healthRow).not.toHaveProperty('questions_by_cause');
  });

  it('logs nothing when no cause has a loss since the last report', async () => {
    wireFromMock();
    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          status: 'online',
          silent_losses: { held_to_lens: { since_report: 0, total: 4 } },
          questions_by_cause: {},
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['a list', [1, 2]],
    ['a negative count', { held_to_lens: { since_report: -1, total: 0 } }],
    ['a bad cause name', { 'Held To Lens': { since_report: 1, total: 1 } }],
    [
      'too many causes',
      Object.fromEntries(
        Array.from({ length: 33 }, (_, index) => [`cause_${index}`, { since_report: 1, total: 1 }]),
      ),
    ],
  ])('records the heartbeat and logs one warning when loss counters are %s', async (_name, bad) => {
    const { agentUpdateChain } = wireFromMock();
    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: { status: 'online', silent_losses: bad, questions_by_cause: bad },
      }),
    );

    expect(res.status).toBe(200);
    expect(agentUpdateChain._update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'online' }),
    );
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith('agent loss counters malformed', {
      agent_id: AGENT_ID,
      organization_id: ORG_ID,
      fields: ['silent_losses', 'questions_by_cause'],
    });
  });

  it('still logs a well-formed counter field beside a malformed one', async () => {
    wireFromMock();
    const res = await postHeartbeat(
      makeHeartbeatReq({
        body: {
          silent_losses: { held_to_lens: { since_report: 1 } },
          questions_by_cause: { queue_full: { since_report: 1, total: 5 } },
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(loggerWarnMock).toHaveBeenCalledTimes(2);
    expect(loggerWarnMock).toHaveBeenCalledWith('agent loss counters malformed', {
      agent_id: AGENT_ID,
      organization_id: ORG_ID,
      fields: ['silent_losses'],
    });
    expect(loggerWarnMock).toHaveBeenCalledWith('agent camera questions by cause', {
      agent_id: AGENT_ID,
      organization_id: ORG_ID,
      questions_by_cause: { queue_full: { since_report: 1, total: 5 } },
    });
  });

  it('rejects an oversized heartbeat before updating the agent', async () => {
    const { agentUpdateChain } = wireFromMock();
    const req = makeHeartbeatReq({ body: { agent_version: 'x'.repeat(65_536) } });

    const res = await postHeartbeat(req);

    expect(res.status).toBe(413);
    expect(agentUpdateChain._update).not.toHaveBeenCalled();
  });
});
