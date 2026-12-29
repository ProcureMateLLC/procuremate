import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getSessionMock,
  camerasQueryMock,
  roomsQueryMock,
  zonesQueryMock,
  cameraSelectMock,
  cameraEqMock,
  agentQueryMock,
  siblingsQueryMock,
  siblingsNeqMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  camerasQueryMock: vi.fn(),
  roomsQueryMock: vi.fn(),
  zonesQueryMock: vi.fn(),
  cameraSelectMock: vi.fn(),
  cameraEqMock: vi.fn(),
  agentQueryMock: vi.fn(),
  siblingsQueryMock: vi.fn(),
  siblingsNeqMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'view-test-secret' }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: (table: string) => {
        if (table === 'agents') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({ maybeSingle: agentQueryMock }),
              }),
            }),
          };
        }
        if (table === 'cameras') {
          return {
            select: (columns: string) => {
              // The sibling-camera query embeds the owning agent; the main
              // setup query does not.
              if (columns.includes('owner:agents')) {
                return {
                  eq: () => ({
                    eq: () => ({
                      neq: (column: string, value: string) => {
                        siblingsNeqMock(column, value);
                        return { range: siblingsQueryMock };
                      },
                    }),
                  }),
                };
              }
              cameraSelectMock(columns);
              return {
                eq: (column: string, value: string) => {
                  cameraEqMock(column, value);
                  return {
                    eq: (nextColumn: string, nextValue: string) => {
                      cameraEqMock(nextColumn, nextValue);
                      return {
                        order: () => ({ range: camerasQueryMock }),
                      };
                    },
                  };
                },
              };
            },
          };
        }
        if (table === 'rooms') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({ range: roomsQueryMock }),
              }),
            }),
          };
        }
        if (table === 'zones') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  in: () => ({ order: zonesQueryMock }),
                }),
              }),
            }),
          };
        }
        throw new Error(`unexpected table: ${table}`);
      },
    }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { GET } from '../route';
import { verifyCameraViewAssertion, verifyBridgeAssertion } from '@/lib/camera/bridge-session';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

function request(agentId: string | null = AGENT_ID) {
  const query = agentId ? `?agent_id=${agentId}` : '';
  return new Request(`http://test/api/ui/cameras/setup${query}`);
}

beforeEach(() => {
  getSessionMock.mockReset();
  camerasQueryMock.mockReset();
  roomsQueryMock.mockReset();
  zonesQueryMock.mockReset();
  cameraSelectMock.mockReset();
  cameraEqMock.mockReset();
  agentQueryMock.mockReset();
  siblingsQueryMock.mockReset();
  siblingsNeqMock.mockReset();
  siblingsQueryMock.mockResolvedValue({ data: [], error: null });
  getSessionMock.mockResolvedValue({
    userId: 'manager-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  agentQueryMock.mockResolvedValue({ data: { id: AGENT_ID }, error: null });
  camerasQueryMock.mockResolvedValue({
    data: [
      {
        id: 'cam-1',
        room_id: null,
        rooms: null,
        device_info: { agent_identity: 'ip:10.0.0.2' },
        mac_address: null,
        ip_address: '10.0.0.2',
        status: 'discovered',
      },
    ],
    error: null,
  });
  roomsQueryMock.mockResolvedValue({
    data: [
      { id: 'room-1', name: 'Storage' },
      { id: 'room-occupied', name: 'Kitchen' },
      { id: 'room-2', name: 'Unassigned' },
      { id: 'room-3', name: 'Receiving' },
    ],
    error: null,
  });
  zonesQueryMock.mockResolvedValue({
    data: [
      {
        camera_id: 'cam-1',
        bounding_box: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 },
        created_at: '2026-08-11T00:00:00Z',
      },
    ],
    error: null,
  });
});

describe('GET /api/ui/cameras/setup', () => {
  it('rejects staff', async () => {
    getSessionMock.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    const res = await GET(request());
    expect(res.status).toBe(403);
    expect(camerasQueryMock).not.toHaveBeenCalled();
  });

  it('returns org-scoped cameras and assignable rooms with assignment context', async () => {
    const res = await GET(request());
    expect(cameraSelectMock).toHaveBeenCalledWith(
      'id, room_id, device_info, mac_address, ip_address, status, rtsp_url, onvif_service_url, onvif_profile_token, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
    );
    expect(cameraEqMock.mock.calls).toEqual([
      ['organization_id', 'org-1'],
      ['agent_ref', AGENT_ID],
    ]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      data: {
        cameras: [
          {
            id: 'cam-1',
            label: 'Unassigned camera',
            device_info: { agent_identity: 'ip:10.0.0.2' },
            mac_address: null,
            ip_address: '10.0.0.2',
            status: 'discovered',
            dismissed: false,
            reconnect_allowed: true,
            reconnect_snapshot: { ip_address: '10.0.0.2', agent_identity: 'ip:10.0.0.2' },
            room_id: null,
            room_name: null,
            monitoring_box: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 },
          },
        ],
        rooms: [
          { id: 'room-1', name: 'Storage' },
          { id: 'room-occupied', name: 'Kitchen' },
        ],
        other_cameras: [],
      },
    });
  });

  it('names each room’s building so the helper can tell two same-named rooms apart', async () => {
    roomsQueryMock.mockResolvedValue({
      data: [
        { id: 'room-1', name: 'Supply', locations: { name: 'North wing' } },
        { id: 'room-2', name: 'Supply', locations: [{ name: 'South wing' }] },
        { id: 'room-3', name: 'Pantry', locations: null },
      ],
      error: null,
    });
    const res = await GET(request());
    const json = (await res.json()) as { data: { rooms: unknown[] } };
    expect(json.data.rooms).toEqual([
      { id: 'room-1', name: 'Supply', building_name: 'North wing' },
      { id: 'room-2', name: 'Supply', building_name: 'South wing' },
      { id: 'room-3', name: 'Pantry', building_name: null },
    ]);
  });

  it('flags a camera dismissed on the Cameras page so the helper page hides it too', async () => {
    const deviceInfo = {
      agent_identity: 'mac:02:00:00:00:00:05',
      setup_dismissed_at: '2026-09-20T10:00:00Z',
    };
    camerasQueryMock.mockResolvedValue({
      data: [
        {
          id: 'cam-1',
          room_id: null,
          rooms: null,
          device_info: deviceInfo,
          mac_address: '02:00:00:00:00:05',
          ip_address: '10.0.0.5',
          status: 'discovered',
        },
      ],
      error: null,
    });

    const res = await GET(request());
    const json = (await res.json()) as {
      data: { cameras: { dismissed: boolean; device_info: unknown }[] };
    };

    expect(json.data.cameras[0]).toMatchObject({ dismissed: true });
    // The helper page matches its local cameras on agent_identity, so it stays.
    expect(json.data.cameras[0]?.device_info).toEqual(deviceInfo);
  });

  it('lists sibling cameras owned by other helpers with owner liveness', async () => {
    siblingsQueryMock.mockResolvedValue({
      data: [
        {
          ip_address: '10.0.0.20',
          mac_address: '02:00:00:00:00:20',
          owner: { status: 'active', last_heartbeat_at: new Date().toISOString() },
        },
        {
          ip_address: '10.0.0.21',
          mac_address: null,
          owner: {
            status: 'active',
            last_heartbeat_at: new Date(Date.now() - 4 * 60_000).toISOString(),
          },
        },
        {
          ip_address: '10.0.0.23',
          mac_address: null,
          owner: {
            status: 'active',
            last_heartbeat_at: new Date(Date.now() - 11 * 60_000).toISOString(),
          },
        },
        {
          ip_address: '10.0.0.22',
          mac_address: '02:00:00:00:00:22',
          owner: { status: 'revoked', last_heartbeat_at: new Date().toISOString() },
        },
      ],
      error: null,
    });

    const res = await GET(request());
    const json = (await res.json()) as {
      data: { other_cameras: { ip_address: string; owner_online: boolean }[] };
    };

    expect(siblingsNeqMock).toHaveBeenCalledWith('agent_ref', AGENT_ID);
    expect(json.data.other_cameras).toMatchObject([
      { ip_address: '10.0.0.20', mac_address: '02:00:00:00:00:20', owner_online: true },
      { ip_address: '10.0.0.21', mac_address: null, owner_online: true },
      { ip_address: '10.0.0.23', mac_address: null, owner_online: false },
      { ip_address: '10.0.0.22', mac_address: '02:00:00:00:00:22', owner_online: false },
    ]);
  });

  it('issues only a view grant for an existing sibling, including while its owner is offline', async () => {
    const org = '22222222-2222-4222-8222-222222222222';
    const user = '33333333-3333-4333-8333-333333333333';
    const camera = '44444444-4444-4444-8444-444444444444';
    const owner = '55555555-5555-4555-8555-555555555555';
    getSessionMock.mockResolvedValue({ userId: user, organizationId: org, role: 'manager' });
    const sibling = {
      id: camera,
      agent_ref: owner,
      status: 'active',
      device_info: {},
      ip_address: '10.0.0.4',
      mac_address: null,
      owner: { status: 'active', last_heartbeat_at: null },
    };
    siblingsQueryMock.mockResolvedValue({
      data: [sibling, { ...sibling, device_info: { setup_dismissed_at: '2026-09-26' } }],
      error: null,
    });
    const response = await GET(request());
    const body = (await response.json()) as {
      data: { other_cameras: { view_assertion: string | null }[] };
    };
    const assertion = body.data.other_cameras[0]!.view_assertion!;
    expect(verifyCameraViewAssertion(assertion, 'view-test-secret')).toMatchObject({
      agent_id: AGENT_ID,
      organization_id: org,
      user_id: user,
      camera_id: camera,
      owner_agent_id: owner,
    });
    expect(verifyBridgeAssertion(assertion, 'view-test-secret')).toBeNull();
    expect(body.data.other_cameras[1]!.view_assertion).toBeNull();
  });

  it('numbers assigned cameras across helpers and renumbers after a sibling is removed', async () => {
    const camera = {
      id: 'cam-2',
      room_id: 'room-1',
      rooms: {
        name: 'Storage',
        cameras: [
          { id: 'cam-2', created_at: '2026-09-08T01:00:00Z' },
          { id: 'cam-1', created_at: '2026-09-08T00:00:00Z' },
        ],
      },
      device_info: {},
      mac_address: null,
      ip_address: '10.0.0.2',
      status: 'active',
    };
    camerasQueryMock.mockResolvedValue({ data: [camera], error: null });
    const response = await GET(request());
    const initialBody = (await response.json()) as {
      data: { cameras: { room_id: string; room_name: string; label: string }[] };
    };
    expect(initialBody.data.cameras[0]).toMatchObject({
      room_id: 'room-1',
      room_name: 'Storage',
      label: 'Storage 2',
    });
    camera.rooms.name = 'Pantry';
    camera.rooms.cameras = [{ id: 'cam-2', created_at: '2026-09-08T01:00:00Z' }];
    const renamed = await GET(request());
    const renamedBody = (await renamed.json()) as typeof initialBody;
    expect(renamedBody.data.cameras[0]).toMatchObject({
      room_id: 'room-1',
      room_name: 'Pantry',
      label: 'Pantry',
    });
  });

  it('returns null instead of exposing a malformed monitoring area', async () => {
    zonesQueryMock.mockResolvedValue({
      data: [{ camera_id: 'cam-1', bounding_box: { x: -1 }, created_at: '2026-08-11' }],
      error: null,
    });

    const res = await GET(request());
    const json = (await res.json()) as {
      data: { cameras: { monitoring_box: unknown }[] };
    };

    expect(json.data.cameras[0]?.monitoring_box).toBeNull();
  });

  it('requires the exact paired helper id', async () => {
    const res = await GET(request(null));
    expect(res.status).toBe(422);
    expect(camerasQueryMock).not.toHaveBeenCalled();
  });

  it('returns an explicit workspace mismatch before loading camera details', async () => {
    agentQueryMock.mockResolvedValue({ data: null, error: null });

    const res = await GET(request());

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'wrong_workspace' },
    });
    expect(camerasQueryMock).not.toHaveBeenCalled();
  });
});
