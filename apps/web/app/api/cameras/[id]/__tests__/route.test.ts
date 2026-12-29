import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  getSessionMock,
  rpcMock,
  updateMock,
  singleMock,
  eqMock,
  filterMock,
  isMock,
  listMock,
  removeMock,
  warnMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  rpcMock: vi.fn(),
  updateMock: vi.fn(),
  singleMock: vi.fn(),
  eqMock: vi.fn(),
  filterMock: vi.fn(),
  isMock: vi.fn(),
  listMock: vi.fn(),
  removeMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    storage: { from: () => ({ list: listMock, remove: removeMock }) },
  }),
}));
vi.mock('@/lib/logger', () => ({ logger: { warn: warnMock, error: vi.fn() } }));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => {
    const chain = {
      update: updateMock,
      select: vi.fn().mockReturnThis(),
      eq: eqMock,
      filter: filterMock,
      is: isMock,
      single: singleMock,
      maybeSingle: singleMock,
    };
    updateMock.mockReturnValue(chain);
    eqMock.mockReturnValue(chain);
    filterMock.mockReturnValue(chain);
    isMock.mockReturnValue(chain);
    return Promise.resolve({ from: () => chain, rpc: rpcMock });
  },
}));

import { DELETE, GET, PATCH } from '../route';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const params = { params: Promise.resolve({ id: CAMERA_ID }) };
const invalidParams = { params: Promise.resolve({ id: 'not-a-camera-id' }) };

function request(body: unknown, origin?: string) {
  return new Request(`http://test/api/cameras/${CAMERA_ID}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      host: 'test',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function deleteRequest(origin?: string) {
  return new Request(`http://test/api/cameras/${CAMERA_ID}`, {
    method: 'DELETE',
    headers: { host: 'test', ...(origin ? { origin } : {}) },
  }) as unknown as NextRequest;
}

function getRequest() {
  return new Request(`http://test/api/cameras/${CAMERA_ID}`) as unknown as NextRequest;
}

beforeEach(() => {
  getSessionMock.mockReset();
  rpcMock.mockReset();
  updateMock.mockReset();
  singleMock.mockReset();
  eqMock.mockReset();
  filterMock.mockReset();
  isMock.mockReset();
  getSessionMock.mockResolvedValue({
    userId: 'manager-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  rpcMock.mockResolvedValue({ data: { disposition: 'deleted' }, error: null });
  singleMock.mockResolvedValue({
    data: { id: CAMERA_ID, label: 'Shelf', status: 'active' },
    error: null,
  });
  listMock.mockReset();
  removeMock.mockReset();
  warnMock.mockReset();
  listMock.mockResolvedValue({ data: [], error: null });
  removeMock.mockResolvedValue({ error: null });
});

describe('GET /api/cameras/[id]', () => {
  it('uses the current room name instead of a stale camera label', async () => {
    for (const name of ['Supply Room', 'Pantry']) {
      singleMock.mockResolvedValue({
        data: { id: CAMERA_ID, label: 'Old camera', rooms: { name }, status: 'active' },
        error: null,
      });
      const response = await GET(getRequest(), params);
      expect(await response.json()).toMatchObject({ ok: true, data: { label: name } });
    }
    expect(eqMock).toHaveBeenCalledWith('organization_id', 'org-1');
  });

  it('uses the same not_found envelope for a valid missing id', async () => {
    singleMock.mockResolvedValue({ data: null, error: null });

    const response = await GET(getRequest(), params);
    const json = (await response.json()) as {
      ok: boolean;
      error?: { code?: string };
    };

    expect(response.status).toBe(404);
    expect(json).toEqual(
      expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'not_found' }) }),
    );
  });
});

describe('PATCH /api/cameras/[id]', () => {
  it.each(['active', 'paused'] as const)(
    'returns the current numbered room name when %s',
    async (status) => {
      singleMock.mockResolvedValue({
        data: {
          id: CAMERA_ID,
          status,
          rooms: {
            name: 'Pantry',
            cameras: [
              { id: CAMERA_ID, created_at: '2026-09-01' },
              { id: 'other-camera', created_at: '2026-09-02' },
            ],
          },
        },
        error: null,
      });
      const response = await PATCH(request({ status }), params);
      expect(await response.json()).toEqual({
        ok: true,
        data: { id: CAMERA_ID, status, label: 'Pantry 1' },
      });
    },
  );

  it('rejects cross-origin camera changes', async () => {
    const response = await PATCH(request({ status: 'active' }, 'https://evil.example'), params);
    expect(response.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('keeps staff read-only', async () => {
    getSessionMock.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    const response = await PATCH(request({ status: 'active' }), params);
    expect(response.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('returns not found for a malformed camera id without reaching persistence', async () => {
    const response = await PATCH(request({ status: 'active' }), invalidParams);

    expect(response.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects an oversized patch before changing the camera', async () => {
    const response = await PATCH(request({ label: 'x'.repeat(9_000) }), params);

    expect(response.status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('resumes through the room-validating RPC instead of a direct active update', async () => {
    const response = await PATCH(request({ status: 'active' }), params);
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('resume_camera_monitoring', {
      p_camera_id: CAMERA_ID,
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('refuses a network camera without its clip OK with its own code, before the RPC', async () => {
    // The code lets a control that did not show the notice show it now and retry.
    singleMock.mockResolvedValueOnce({
      data: {
        connection_type: 'rtsp',
        frame_egress_acknowledged_at: null,
        frame_egress_acknowledged_by: null,
        frame_egress_consent_version: null,
      },
      error: null,
    });
    const response = await PATCH(request({ status: 'active' }), params);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: {
        code: 'clip_consent_required',
        message: expect.stringContaining('Open Cameras and press Resume monitoring'),
      },
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('allows an admin to pause without invoking the activation RPC', async () => {
    singleMock.mockResolvedValue({
      data: { id: CAMERA_ID, label: 'Shelf', status: 'paused' },
      error: null,
    });
    const response = await PATCH(request({ status: 'paused' }), params);
    expect(response.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ status: 'paused' });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects obsolete rename writes instead of saving a name no surface uses', async () => {
    const response = await PATCH(request({ label: 'Dock west' }), params);
    expect(response.status).toBe(422);
    expect(updateMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('dismisses a discovered camera without deleting it or losing its identity', async () => {
    singleMock
      .mockResolvedValueOnce({
        data: {
          id: CAMERA_ID,
          status: 'discovered',
          device_info: { agent_identity: 'mac:AA:BB:CC:DD:EE:FF' },
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { id: CAMERA_ID, label: 'Shelf', status: 'discovered' },
        error: null,
      });

    const response = await PATCH(request({ setup_dismissed: true }), params);

    expect(response.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({
      device_info: {
        agent_identity: 'mac:AA:BB:CC:DD:EE:FF',
        setup_dismissed_at: expect.any(String),
      },
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('restores through the guarded RPC and reads back the setup state', async () => {
    singleMock.mockResolvedValue({
      data: { id: CAMERA_ID, status: 'discovered', rooms: null },
      error: null,
    });
    const response = await PATCH(request({ setup_dismissed: false }), params);
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('restore_camera', { p_camera_id: CAMERA_ID });
    expect(updateMock).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ data: { status: 'discovered' } });
  });

  it('keeps a restoration refusal visible without a partial write', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'not found: camera' } });
    const response = await PATCH(request({ setup_dismissed: false }), params);
    expect(response.status).toBe(404);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/cameras/[id]', () => {
  it('rejects cross-origin deletes', async () => {
    const response = await DELETE(deleteRequest('https://evil.example'), params);
    expect(response.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('refuses a staff delete', async () => {
    getSessionMock.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    const response = await DELETE(deleteRequest(), params);
    expect(response.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('401s without a session', async () => {
    getSessionMock.mockResolvedValue(null);
    const response = await DELETE(deleteRequest(), params);
    expect(response.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('deletes through the guarded RPC and clears the camera’s stored frames', async () => {
    listMock.mockResolvedValue({ data: [{ name: 'a.jpg' }, { name: 'b.jpg' }], error: null });
    const response = await DELETE(deleteRequest(), params);
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('remove_camera_safely', { p_camera_id: CAMERA_ID });
    expect(removeMock).toHaveBeenCalledWith([
      `org/org-1/${CAMERA_ID}/a.jpg`,
      `org/org-1/${CAMERA_ID}/b.jpg`,
    ]);
  });

  // An in-flight result must finish before the camera is removed.
  it('keeps saved images when history requires retaining the camera', async () => {
    rpcMock.mockResolvedValue({ data: { disposition: 'removed' }, error: null });
    const response = await DELETE(deleteRequest(), params);
    expect(await response.json()).toMatchObject({ data: { removed: true, deleted: false } });
    expect(listMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('surfaces the RPC conflict while hosted inference is still in flight', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'conflict: camera inference is still processing or awaiting delivery' },
    });
    const response = await DELETE(deleteRequest(), params);
    expect(response.status).toBeGreaterThanOrEqual(400);
    // The row survives, so its images must not be swept.
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('still succeeds when storage cleanup fails, and says so in the log', async () => {
    listMock.mockResolvedValue({ data: null, error: { message: 'bucket unavailable' } });
    const response = await DELETE(deleteRequest(), params);
    expect(response.status).toBe(200);
    expect(warnMock).toHaveBeenCalledWith(
      'camera image cleanup failed',
      expect.objectContaining({ message: 'bucket unavailable' }),
    );
  });
});
