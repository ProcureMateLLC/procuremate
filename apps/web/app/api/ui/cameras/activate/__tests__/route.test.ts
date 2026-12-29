import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { getSessionMock, rpcMock, warnMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  warnMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({ logger: { warn: warnMock, error: vi.fn() } }));
vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../route';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '22222222-2222-4222-8222-222222222222';

function post(body: unknown, origin?: string) {
  return POST(
    new Request('http://test/api/ui/cameras/activate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        host: 'test',
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify(body),
    }) as NextRequest,
  );
}

beforeEach(() => {
  warnMock.mockReset();
  getSessionMock.mockReset();
  rpcMock.mockReset();
  getSessionMock.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  rpcMock.mockResolvedValue({
    data: { camera_id: CAMERA_ID, room_id: ROOM_ID, room_name: 'Storage' },
    error: null,
  });
});

describe('POST /api/ui/cameras/activate', () => {
  const replacement = {
    camera_id: CAMERA_ID,
    room_id: ROOM_ID,
    label: 'Shelf',
    frame_egress_acknowledged: true,
    replace_camera_id: '33333333-3333-4333-8333-333333333333',
  };

  it('replaces using one guarded RPC with the confirmed previous camera', async () => {
    expect((await post(replacement)).status).toBe(200);
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('replace_camera_for_room', {
      p_camera_id: CAMERA_ID,
      p_room_id: ROOM_ID,
      p_label: 'Unassigned camera',
      p_frame_egress_acknowledged: true,
      p_expected_camera_id: replacement.replace_camera_id,
    });
  });

  it('rejects an invalid expected camera before any RPC', async () => {
    expect((await post({ ...replacement, replace_camera_id: 'bad' })).status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('returns a conflict if the assignment changed after confirmation', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'conflict: camera assignment changed; reopen camera setup' },
    });
    const res = await post(replacement);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: { message: 'Camera assignment changed; reopen camera setup' },
    });
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['activation', { ...replacement, replace_camera_id: undefined }],
    ['replacement', replacement],
  ])('says a room already has a camera with 409 room_has_camera on %s', async (_name, body) => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        message: 'conflict: Pantry already has a camera. Replace it or choose another room.',
      },
    });
    const res = await post(body);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'room_has_camera',
        message: 'Pantry already has a camera. Replace it or choose another room.',
      },
    });
  });

  it.each([
    ['activation', { ...replacement, replace_camera_id: undefined }],
    ['replacement', replacement],
  ])('names a full camera allowance and the fix on %s', async (_name, body) => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        message:
          'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
      },
    });
    const res = await post(body);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: {
        code: 'camera_allowance_reached',
        message:
          'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
      },
    });
  });

  it('does not fall back to detaching when the replacement migration is unavailable', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'missing function' },
    });
    const res = await post(replacement);
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'replacement_unavailable' } });
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized replacement bodies', async () => {
    expect((await post({ ...replacement, padding: 'x'.repeat(9000) })).status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin activation before session or RPC work', async () => {
    const res = await post(
      { camera_id: CAMERA_ID, room_id: ROOM_ID, label: 'Shelf' },
      'https://evil.example',
    );
    expect(res.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await post({ camera_id: CAMERA_ID, room_id: ROOM_ID, label: 'Shelf' });
    expect(res.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects staff before calling the privileged RPC', async () => {
    getSessionMock.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    const res = await post({ camera_id: CAMERA_ID, room_id: ROOM_ID, label: 'Shelf' });
    expect(res.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('validates camera and room UUIDs', async () => {
    const res = await post({
      camera_id: 'bad',
      room_id: ROOM_ID,
      label: ' ',
      frame_egress_acknowledged: true,
    });
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('requires explicit frame-egress acknowledgement', async () => {
    const res = await post({ camera_id: CAMERA_ID, room_id: ROOM_ID, label: 'Shelf' });
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('uses one atomic database RPC for activation and room assignment', async () => {
    const res = await post({
      camera_id: CAMERA_ID,
      room_id: ROOM_ID,
      frame_egress_acknowledged: true,
    });
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('activate_camera_for_room', {
      p_camera_id: CAMERA_ID,
      p_room_id: ROOM_ID,
      p_label: 'Unassigned camera',
      p_frame_egress_acknowledged: true,
    });
    expect(await res.json()).toEqual({
      ok: true,
      data: { camera_id: CAMERA_ID, room_id: ROOM_ID, room_name: 'Storage' },
    });
  });

  it('maps a room/helper ownership rejection to a safe 403', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'forbidden: camera not owned by this helper' },
    });
    const res = await post({
      camera_id: CAMERA_ID,
      room_id: ROOM_ID,
      label: 'Shelf',
      frame_egress_acknowledged: true,
    });
    expect(res.status).toBe(403);
  });
});

const activation = {
  camera_id: CAMERA_ID,
  room_id: ROOM_ID,
  frame_egress_acknowledged: true,
  clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
};
it.each([undefined, '33333333-3333-4333-8333-333333333333'])(
  'records consent after activation/replacement (%s) and preserves its response',
  async (replace_camera_id) => {
    const res = await post({ ...activation, replace_camera_id });
    expect(res.status).toBe(200);
    expect(rpcMock.mock.calls.map((call) => call[0] as unknown)).toEqual([
      replace_camera_id ? 'replace_camera_for_room' : 'activate_camera_for_room',
      'record_camera_clip_consent',
    ]);
    expect(rpcMock).toHaveBeenLastCalledWith('record_camera_clip_consent', {
      p_camera_id: CAMERA_ID,
      p_consent_version: CAMERA_CLIP_CONSENT_VERSION,
    });
    expect(await res.json()).toEqual({
      ok: true,
      data: { camera_id: CAMERA_ID, room_id: ROOM_ID, room_name: 'Storage' },
    });
  },
);
it('refuses an outdated notice before any activation RPC', async () => {
  const res = await post({ ...activation, clip_consent_version: 'clips-old-1' });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: 'clip_consent_outdated' } });
  expect(rpcMock).not.toHaveBeenCalled();
});
it.each([false, true])(
  'reports completed setup separately when recording consent fails (throws %s)',
  async (throws) => {
    rpcMock.mockResolvedValueOnce({ data: { camera_id: CAMERA_ID }, error: null });
    if (throws) rpcMock.mockRejectedValueOnce(new Error('write unavailable'));
    else rpcMock.mockResolvedValueOnce({ data: null, error: { message: 'write unavailable' } });
    const res = await post(activation);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: {
        code: 'clip_consent_not_recorded',
        message:
          'The camera is set up. Open the Cameras page and confirm its camera notice to start watching.',
      },
    });
    expect(rpcMock).toHaveBeenCalledTimes(2);
    expect(warnMock).toHaveBeenCalledWith('camera clip consent not recorded', {
      camera_id: CAMERA_ID,
      message: 'write unavailable',
    });
  },
);
