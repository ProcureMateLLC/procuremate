import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  authenticateAgentMock,
  checkRateLimitMock,
  fromMock,
  rpcMock,
  loggerErrorMock,
  loggerWarnMock,
} = vi.hoisted(() => ({
  authenticateAgentMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  fromMock: vi.fn(),
  rpcMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({
  authenticateAgent: authenticateAgentMock,
}));
vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: vi.fn().mockResolvedValue({ allowed: true, capacity: 6, allocated: 1 }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock, rpc: rpcMock }),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: checkRateLimitMock,
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: loggerWarnMock, error: loggerErrorMock },
}));

import { MONITORING_AREA_LABEL, monitoringConfigRevision } from '@/lib/cameras/monitoring-area';
import { GET } from '../route';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';

const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const ORG_ID = '11111111-1111-4111-a111-111111111111';
const CAMERA_ID = '33333333-3333-4333-a333-333333333333';
const OTHER_CAMERA_ID = '44444444-4444-4444-a444-444444444444';
const ROOM_ID = '55555555-5555-4555-a555-555555555555';
const OTHER_ROOM_ID = '66666666-6666-4666-a666-666666666666';

/**
 * A PostgREST list query with no terminal method — the route awaits the builder
 * itself (`await sb.from('rooms').select(...).eq(...)`), so the fake has to be
 * thenable rather than expose `single()`/`maybeSingle()`.
 */
function listChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    or: vi.fn(() => chain),
    order: vi.fn(() => chain),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
  };
  return chain;
}

interface WireOptions {
  cameras?: {
    id: string;
    status: string;
    room_id?: string | null;
    device_info?: unknown;
    frame_egress_acknowledged_at?: string | null;
    frame_egress_acknowledged_by?: string | null;
    frame_egress_consent_version?: string | null;
  }[];
  camerasError?: unknown;
  rooms?: { id: string; name: string }[];
  roomsError?: unknown;
  zones?: { camera_id: string | null; bounding_box: unknown; created_at: string }[];
  zonesError?: unknown;
}

/**
 * Call order for GET /api/agent/cameras:
 *   1. from('cameras') — the agent's own cameras
 *   2. from('rooms')  \_ issued together via Promise.all
 *   3. from('zones')  /
 */
function wire(options: WireOptions = {}) {
  const camerasChain = listChain({
    data: (options.cameras ?? [{ id: CAMERA_ID, status: 'active' }]).map((camera) => ({
      room_id: ROOM_ID,
      frame_egress_acknowledged_at: '2026-08-01T00:00:00.000Z',
      frame_egress_acknowledged_by: '77777777-7777-4777-a777-777777777777',
      frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
      ...camera,
    })),
    error: options.camerasError ?? null,
  });
  const roomsChain = listChain({
    data: options.rooms ?? [{ id: ROOM_ID, name: 'Supply room' }],
    error: options.roomsError ?? null,
  });
  const zonesChain = listChain({
    data: options.zones ?? [],
    error: options.zonesError ?? null,
  });

  fromMock.mockImplementation((table: string) => {
    if (table === 'cameras') return camerasChain;
    if (table === 'rooms') return roomsChain;
    if (table === 'zones') return zonesChain;
    throw new Error(`unexpected table ${table}`);
  });

  return { camerasChain, roomsChain, zonesChain };
}

function makeReq(token: string | null = 'test-agent-token') {
  return new Request('http://test/api/agent/cameras', {
    method: 'GET',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }) as unknown as NextRequest;
}

interface CameraConfig {
  camera_id: string;
  room_id: string;
  monitoring_box: { x: number; y: number; width: number; height: number } | null;
  monitoring_config_revision: string | null;
  catalog_version: string | null;
  monitoring_resumed_at?: string;
  monitoring_access_expires_at?: string;
}

async function readCameras(response: Response): Promise<CameraConfig[]> {
  const body = (await response.json()) as { ok: boolean; data: { cameras: CameraConfig[] } };
  expect(body.ok).toBe(true);
  return body.data.cameras;
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error: { code: string } };
  return body.error.code;
}

beforeEach(() => {
  fromMock.mockReset();
  rpcMock.mockReset();
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null);
  loggerErrorMock.mockReset();
  loggerWarnMock.mockReset();
  authenticateAgentMock.mockReset();
  authenticateAgentMock.mockResolvedValue({ agentId: AGENT_ID, organizationId: ORG_ID });
});

describe('GET /api/agent/cameras', () => {
  it('passes the exact trial deadline to an expiry-aware runtime', async () => {
    const deadline = '2026-11-17T12:00:00Z';
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: true,
      capacity: 1,
      allocated: 1,
      trialEndsAt: deadline,
      message: '',
    });
    wire({ cameras: [{ id: CAMERA_ID, status: 'active' }] });
    const request = makeReq();
    request.headers.set('x-procuremate-agent-version', '0.3.19');
    const cameras = await readCameras(await GET(request));
    expect(cameras[0]?.monitoring_access_expires_at).toBe(deadline);
  });
  it('does not start trial monitoring on a runtime that cannot enforce its deadline', async () => {
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: true,
      capacity: 1,
      allocated: 1,
      trialEndsAt: '2026-11-17T12:00:00Z',
      message: '',
    });
    const request = makeReq();
    // Installed 0.3.18 Helpers predate the offline deadline (Release B).
    request.headers.set('x-procuremate-agent-version', '0.3.18');
    expect(await readCameras(await GET(request))).toEqual([]);
    expect(fromMock).not.toHaveBeenCalled();
  });
  it('preserves the exact resume marker for generation-bound heartbeat proof', async () => {
    const marker = '2026-10-07T18:01:02.123456+00:00';
    wire({
      cameras: [
        { id: CAMERA_ID, status: 'active', device_info: { monitoring_resumed_at: marker } },
      ],
    });
    const cameras = await readCameras(await GET(makeReq()));
    expect(cameras[0]?.monitoring_resumed_at).toBe(marker);
  });

  it('omits legacy absence instead of requiring proof from cameras never resumed', async () => {
    wire({ cameras: [{ id: CAMERA_ID, status: 'active', device_info: { brand: 'Tapo' } }] });
    const cameras = await readCameras(await GET(makeReq()));
    expect(cameras[0]).not.toHaveProperty('monitoring_resumed_at');
  });

  it.each([null, 1, '1', 'not a date', '2026-02-30T12:00:00Z'])(
    'retains a present invalid boundary as an empty marker: %j',
    async (marker) => {
      wire({
        cameras: [
          { id: CAMERA_ID, status: 'active', device_info: { monitoring_resumed_at: marker } },
        ],
      });
      const cameras = await readCameras(await GET(makeReq()));
      expect(cameras[0]?.monitoring_resumed_at).toBe('');
    },
  );

  it('returns no monitoring targets when the plan has no camera access', async () => {
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: false,
      trialEndsAt: null,
      capacity: 0,
      allocated: 1,
      message: 'Choose Pro',
    });
    const response = await GET(makeReq());
    expect(await response.json()).toEqual({ ok: true, data: { cameras: [] } });
    expect(fromMock).not.toHaveBeenCalled();
  });
  it('returns 401 without a valid agent token, before touching the database', async () => {
    authenticateAgentMock.mockResolvedValue(null);
    wire();

    const response = await GET(makeReq(null));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('unauthorized');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns a retryable failure when agent authentication storage is unavailable', async () => {
    authenticateAgentMock.mockRejectedValueOnce(new Error('database unavailable'));
    wire();

    const response = await GET(makeReq());

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe('agent_auth_unavailable');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('scopes the camera query to this organization, then to owned-or-claimable cameras', async () => {
    // A helper must never be handed another site's monitoring rectangles: the
    // response tells it exactly which pixels to crop and upload. Within the org,
    // "mine" is owned OR claimable (nobody has decoded a frame inside the stale
    // window) — the exact predicate the heartbeat uses to let a helper take over.
    // The cutoff arithmetic itself is pinned in agent/__tests__/cameras-config.test.ts.
    const { camerasChain } = wire();

    const response = await GET(makeReq());

    expect(response.status).toBe(200);
    expect(camerasChain.eq).toHaveBeenCalledWith('organization_id', ORG_ID);
    expect(camerasChain.eq).toHaveBeenCalledWith('connection_type', 'rtsp');
    expect(camerasChain.or).toHaveBeenCalledTimes(1);
    const orFilter = (camerasChain.or as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(orFilter).toMatch(
      new RegExp(`^agent_ref\\.eq\\.${AGENT_ID},last_seen_at\\.is\\.null,last_seen_at\\.lt\\..+$`),
    );
  });

  it('returns only active cameras', async () => {
    // Paused/discovered cameras are not watched. Returning them would have the
    // helper stream frames from a camera the operator deliberately stopped.
    wire({
      cameras: [
        { id: CAMERA_ID, status: 'active' },
        { id: OTHER_CAMERA_ID, status: 'paused' },
      ],
      rooms: [
        { id: ROOM_ID, name: 'Supply room' },
        { id: OTHER_ROOM_ID, name: 'Pantry' },
      ],
    });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras.map((camera) => camera.camera_id)).toEqual([CAMERA_ID]);
  });

  it('does not tell the helper to watch a camera without frame-egress acknowledgement', async () => {
    wire({
      cameras: [
        {
          id: CAMERA_ID,
          status: 'active',
          frame_egress_acknowledged_at: null,
          frame_egress_acknowledged_by: null,
        },
      ],
    });

    expect(await readCameras(await GET(makeReq()))).toEqual([]);
    expect(fromMock).not.toHaveBeenCalledWith('rooms');
    expect(fromMock).not.toHaveBeenCalledWith('zones');
  });

  it('skips the room and zone reads entirely when no camera is active', async () => {
    wire({ cameras: [{ id: CAMERA_ID, status: 'paused' }] });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras).toEqual([]);
    expect(fromMock).not.toHaveBeenCalledWith('rooms');
    expect(fromMock).not.toHaveBeenCalledWith('zones');
  });

  it.each(['Unassigned', 'Receiving', '  unassigned  '])(
    'excludes a camera whose room is the reserved room %s',
    async (roomName) => {
      // `loadOwnedActiveAgentCamera` refuses evidence from a reserved room, so
      // telling the helper to watch one only produces uploads the ingest route
      // then rejects — frames that left the building for nothing.
      wire({ rooms: [{ id: ROOM_ID, name: roomName }] });

      const cameras = await readCameras(await GET(makeReq()));

      expect(cameras).toEqual([]);
    },
  );

  it('excludes a camera with no room at all', async () => {
    wire({ rooms: [] });

    expect(await readCameras(await GET(makeReq()))).toEqual([]);
  });

  it('routes two cameras in one room with each camera’s own watch area', async () => {
    const firstBox = { x: 0.1, y: 0.1, width: 0.3, height: 0.3 };
    const secondBox = { x: 0.5, y: 0.5, width: 0.4, height: 0.4 };
    const { roomsChain } = wire({
      cameras: [
        { id: CAMERA_ID, status: 'active', room_id: ROOM_ID },
        { id: OTHER_CAMERA_ID, status: 'active', room_id: ROOM_ID },
      ],
      zones: [
        { camera_id: CAMERA_ID, bounding_box: firstBox, created_at: '2026-09-08' },
        { camera_id: OTHER_CAMERA_ID, bounding_box: secondBox, created_at: '2026-09-08' },
      ],
    });
    const cameras = await readCameras(await GET(makeReq()));
    expect(roomsChain.in).toHaveBeenCalledWith('id', [ROOM_ID]);
    expect(cameras).toEqual([
      {
        camera_id: CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: firstBox,
        monitoring_config_revision: monitoringConfigRevision(ROOM_ID, firstBox),
        catalog_version: null,
      },
      {
        camera_id: OTHER_CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: secondBox,
        monitoring_config_revision: monitoringConfigRevision(ROOM_ID, secondBox),
        catalog_version: null,
      },
    ]);
  });

  it('does not assign an unassigned camera to an unrelated returned room', async () => {
    wire({ cameras: [{ id: CAMERA_ID, status: 'active', room_id: null }] });
    expect(await readCameras(await GET(makeReq()))).toEqual([]);
  });

  it('returns the monitoring box from the "Inventory area" zone', async () => {
    const box = { x: 0.1, y: 0.2, width: 0.5, height: 0.25 };
    const { zonesChain } = wire({
      zones: [{ camera_id: CAMERA_ID, bounding_box: box, created_at: '2026-08-01T00:00:00.000Z' }],
    });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras).toEqual([
      {
        camera_id: CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: box,
        monitoring_config_revision: monitoringConfigRevision(ROOM_ID, box),
        catalog_version: null,
      },
    ]);
    // One label, or the helper reconciles to a rectangle nothing writes.
    expect(zonesChain.eq).toHaveBeenCalledWith('label', MONITORING_AREA_LABEL);
    expect(MONITORING_AREA_LABEL).toBe('Inventory area');
  });

  it('picks the OLDEST inventory-area zone when a camera has several', async () => {
    // The area editor updates the original row in place, so the oldest row is
    // the one an admin has been editing; a newer stray row is not the live area.
    const oldest = { x: 0, y: 0, width: 0.4, height: 0.4 };
    const newer = { x: 0.5, y: 0.5, width: 0.5, height: 0.5 };
    wire({
      zones: [
        {
          camera_id: CAMERA_ID,
          bounding_box: oldest,
          created_at: '2026-08-01T00:00:00.000Z',
        },
        {
          camera_id: CAMERA_ID,
          bounding_box: newer,
          created_at: '2026-08-09T00:00:00.000Z',
        },
      ],
    });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras[0]?.monitoring_box).toEqual(oldest);
  });

  it('orders the zone read oldest-first so "oldest wins" is not accidental', async () => {
    const { zonesChain } = wire();

    await GET(makeReq());

    expect(zonesChain.order).toHaveBeenCalledWith('created_at', { ascending: true });
  });

  it('still lists a camera with no monitoring area, as an explicit null', async () => {
    // Absence from this list means "not yours any more"; a null box means "yours,
    // but not configured — stop watching". The helper needs to tell them apart.
    wire({ zones: [] });

    expect(await readCameras(await GET(makeReq()))).toEqual([
      {
        camera_id: CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: null,
        monitoring_config_revision: null,
        catalog_version: null,
      },
    ]);
  });

  it.each([
    ['a width past the frame edge', { x: 0.5, y: 0.5, width: 1.5, height: 0.4 }],
    ['a negative origin', { x: -0.2, y: 0.1, width: 0.4, height: 0.4 }],
    ['a missing dimension', { x: 0.1, y: 0.1, width: 0.4 }],
    ['string coordinates', { x: '0.1', y: '0.1', width: '0.4', height: '0.4' }],
    ['a non-object', 'inventory area'],
    ['null', null],
  ])('reports %s as monitoring_box: null rather than passing it through', async (_label, box) => {
    // `bounding_box` is jsonb, so nothing in the database stops an out-of-range
    // rectangle. Handing one to the helper would make it crop OUTWARD into the
    // wider field of view — the exact thing the normalized box exists to prevent.
    wire({
      zones: [{ camera_id: CAMERA_ID, bounding_box: box, created_at: '2026-08-01T00:00:00.000Z' }],
    });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras).toEqual([
      {
        camera_id: CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: null,
        monitoring_config_revision: null,
        catalog_version: null,
      },
    ]);
  });

  it("does not let one camera's bad zone blank out another camera's good one", async () => {
    wire({
      cameras: [
        { id: CAMERA_ID, status: 'active' },
        { id: OTHER_CAMERA_ID, status: 'active', room_id: OTHER_ROOM_ID },
      ],
      rooms: [
        { id: ROOM_ID, name: 'Supply room' },
        { id: OTHER_ROOM_ID, name: 'Pantry' },
      ],
      zones: [
        {
          camera_id: CAMERA_ID,
          bounding_box: { x: 0, y: 0, width: 9, height: 9 },
          created_at: '2026-08-01T00:00:00.000Z',
        },
        {
          camera_id: OTHER_CAMERA_ID,
          bounding_box: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
          created_at: '2026-08-02T00:00:00.000Z',
        },
      ],
    });

    const cameras = await readCameras(await GET(makeReq()));

    expect(cameras).toEqual([
      {
        camera_id: CAMERA_ID,
        room_id: ROOM_ID,
        monitoring_box: null,
        monitoring_config_revision: null,
        catalog_version: null,
      },
      {
        camera_id: OTHER_CAMERA_ID,
        room_id: OTHER_ROOM_ID,
        monitoring_box: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
        monitoring_config_revision: monitoringConfigRevision(OTHER_ROOM_ID, {
          x: 0.1,
          y: 0.1,
          width: 0.3,
          height: 0.3,
        }),
        catalog_version: null,
      },
    ]);
  });

  it('returns the rate-limit response instead of a camera list when throttled', async () => {
    const throttled = new Response('slow down', { status: 429 });
    checkRateLimitMock.mockResolvedValue(throttled);
    wire();

    const response = await GET(makeReq());

    expect(response.status).toBe(429);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it.each<[string, WireOptions]>([
    ['cameras', { camerasError: { message: 'cameras exploded' } }],
    ['rooms', { roomsError: { message: 'rooms exploded' } }],
    ['zones', { zonesError: { message: 'zones exploded' } }],
  ])(
    '500s on a %s read failure rather than reporting a partial config',
    async (_table, failure) => {
      // A partial list reads as "these cameras are no longer yours" and would stop
      // the helper watching shelves that are perfectly fine.
      wire(failure);

      const response = await GET(makeReq());

      expect(response.status).toBe(500);
      expect(await errorCode(response)).toBe('internal');
    },
  );
});

describe('GET /api/agent/cameras with the retired embedding catalog', () => {
  it('keeps catalog_version null without product reads or warnings', async () => {
    const box = { x: 0.1, y: 0.2, width: 0.5, height: 0.25 };
    wire({
      zones: [{ camera_id: CAMERA_ID, bounding_box: box, created_at: '2026-08-01T00:00:00.000Z' }],
    });

    const response = await GET(makeReq());

    expect(response.status).toBe(200);
    // The exact document the Helper parses, key for key.
    expect(await response.json()).toStrictEqual({
      ok: true,
      data: {
        cameras: [
          {
            camera_id: CAMERA_ID,
            room_id: ROOM_ID,
            monitoring_box: box,
            monitoring_config_revision: monitoringConfigRevision(ROOM_ID, box),
            catalog_version: null,
          },
        ],
      },
    });
    // No product or fingerprint reads: only the three configuration reads.
    expect(fromMock.mock.calls.map(([table]) => table as string)).toEqual([
      'cameras',
      'rooms',
      'zones',
    ]);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });
});

it.each([null, 'clips-old-1'])('omits active cameras with consent version %s', async (version) => {
  const { camerasChain } = wire({
    cameras: [{ id: CAMERA_ID, status: 'active', frame_egress_consent_version: version }],
  });
  expect(await readCameras(await GET(makeReq()))).toEqual([]);
  expect(camerasChain.select).toHaveBeenCalledWith(
    expect.stringContaining('frame_egress_consent_version'),
  );
});
