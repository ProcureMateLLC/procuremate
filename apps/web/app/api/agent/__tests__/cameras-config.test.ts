import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const { fromMock, checkRateLimitMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: vi.fn().mockResolvedValue({ allowed: true, capacity: 6, allocated: 1 }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock }),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: checkRateLimitMock,
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET as getCameraConfig } from '../cameras/route';
import { CAMERA_STALE_WINDOW_MS } from '@/lib/cameras/liveness';
import { monitoringConfigRevision } from '@/lib/cameras/monitoring-area';

const AGENT_ID = 'ag-1';
const ORG_ID = 'o-1';
const OWNED_CAM = '11111111-1111-4111-a111-111111111111';
const STALE_CAM = '33333333-3333-4333-a333-333333333333';
const ROOM_A = '22222222-2222-4222-a222-222222222222';
const ROOM_B = '44444444-4444-4444-a444-444444444444';

/** Fluent chain where every filter returns `this` and awaiting yields `result`. */
function thenableChain(result: { data: unknown; error: unknown }) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    then: (
      resolve: (value: { data: unknown; error: unknown }) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function agentAuthChain() {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: {
        id: AGENT_ID,
        organization_id: ORG_ID,
        status: 'online',
        agent_version: '0.2.0',
      },
      error: null,
    }),
  };
}

function makeReq() {
  return new Request('http://test/api/agent/cameras', {
    method: 'GET',
    headers: { Authorization: 'Bearer test-agent-token' },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  fromMock.mockReset();
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null);
});

describe('GET /api/agent/cameras', () => {
  it('hands out config for owned cameras and for claimable (stale) ones', async () => {
    const acknowledged = {
      status: 'active',
      frame_egress_acknowledged_at: '2026-08-20T00:00:00.000Z',
      frame_egress_acknowledged_by: 'user-1',
      frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
    };
    const camerasChain = thenableChain({
      data: [
        { id: OWNED_CAM, room_id: ROOM_A, ...acknowledged },
        { id: STALE_CAM, room_id: ROOM_B, ...acknowledged },
      ],
      error: null,
    });
    const roomsChain = thenableChain({
      data: [
        { id: ROOM_A, name: 'Medical' },
        {
          id: ROOM_B,
          name: 'Pantry',
          camera_stock_state: { capture_epoch: '11111111-2222-4333-a444-555555555555' },
        },
      ],
      error: null,
    });
    const zonesChain = thenableChain({
      data: [
        {
          camera_id: STALE_CAM,
          bounding_box: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
          created_at: '2026-08-20T00:00:00.000Z',
        },
      ],
      error: null,
    });
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') return agentAuthChain();
      if (table === 'cameras') return camerasChain;
      if (table === 'rooms') return roomsChain;
      if (table === 'zones') return zonesChain;
      throw new Error(`Unexpected table: ${table}`);
    });

    const before = Date.now();
    const res = await getCameraConfig(makeReq());
    expect(res.status).toBe(200);

    // The ownership predicate: mine, OR nobody has seen a frame inside the
    // stale window. This is what lets a helper that holds a camera locally
    // start a worker and prove a frame when the camera is stuck on a
    // live-but-silent helper — absent from the list, no worker ever runs.
    expect(camerasChain.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['connection_type', 'rtsp'],
    ]);
    const orFilter = camerasChain.or.mock.calls[0]?.[0] as string;
    const match = new RegExp(
      `^agent_ref\\.eq\\.${AGENT_ID},last_seen_at\\.is\\.null,last_seen_at\\.lt\\.(.+)$`,
    ).exec(orFilter);
    expect(match).not.toBeNull();
    const cutoff = Date.parse(match![1]!);
    expect(before - cutoff).toBeGreaterThanOrEqual(CAMERA_STALE_WINDOW_MS - 1_000);
    expect(before - cutoff).toBeLessThanOrEqual(CAMERA_STALE_WINDOW_MS + 5_000);

    // Both cameras come back with their room and (validated) area; the helper
    // decides locally which of them it actually holds.
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        cameras: {
          camera_id: string;
          room_id: string;
          monitoring_box: unknown;
          monitoring_config_revision: string | null;
          catalog_version: string | null;
        }[];
      };
    };
    expect(body.ok).toBe(true);
    // catalog_version is null here because no encoder is configured in tests;
    // recognition pauses while ordinary frame liveness keeps running.
    expect(body.data.cameras).toEqual([
      {
        camera_id: OWNED_CAM,
        room_id: ROOM_A,
        monitoring_box: null,
        monitoring_config_revision: null,
        catalog_version: null,
      },
      {
        camera_id: STALE_CAM,
        room_id: ROOM_B,
        monitoring_box: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        monitoring_config_revision:
          monitoringConfigRevision(ROOM_B, {
            x: 0.1,
            y: 0.1,
            width: 0.5,
            height: 0.5,
          }) + ':stock:11111111-2222-4333-a444-555555555555',
        catalog_version: null,
      },
    ]);
  });

  it('returns an empty list without touching rooms or zones when nothing qualifies', async () => {
    const camerasChain = thenableChain({ data: [], error: null });
    fromMock.mockImplementation((table: string) => {
      if (table === 'agents') return agentAuthChain();
      if (table === 'cameras') return camerasChain;
      throw new Error(`Unexpected table: ${table}`);
    });

    const res = await getCameraConfig(makeReq());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: { cameras: unknown[] } };
    expect(body.data.cameras).toEqual([]);
    expect(fromMock).not.toHaveBeenCalledWith('rooms');
    expect(fromMock).not.toHaveBeenCalledWith('zones');
  });
});

it.each([null, 'clips-old-1'])(
  'does not hand out an active camera with consent version %s',
  async (version) => {
    const cameras = thenableChain({
      data: [
        {
          id: OWNED_CAM,
          room_id: ROOM_A,
          status: 'active',
          frame_egress_acknowledged_at: '2026-08-20T00:00:00Z',
          frame_egress_acknowledged_by: 'user-1',
          frame_egress_consent_version: version,
        },
      ],
      error: null,
    });
    fromMock.mockImplementation((table: string) =>
      table === 'agents'
        ? agentAuthChain()
        : table === 'cameras'
          ? cameras
          : thenableChain({ data: [], error: null }),
    );
    const response = await getCameraConfig(makeReq());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, data: { cameras: [] } });
  },
);
