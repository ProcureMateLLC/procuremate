import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  audit: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: mocks.audit }));

import { POST } from '../route';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '22222222-2222-4222-8222-222222222222';
const body = { camera_id: CAMERA_ID, room_id: ROOM_ID };
const session = { userId: 'user-1', organizationId: 'org-1', role: 'manager' };

function request(raw: string, origin?: string): NextRequest {
  return new Request('http://test/api/ui/cameras/room', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: 'test', ...(origin ? { origin } : {}) },
    body: raw,
  }) as NextRequest;
}

function post(value: unknown = body, origin?: string) {
  return POST(request(JSON.stringify(value), origin));
}

function cameraRow(connectionType: string) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    maybeSingle: vi
      .fn()
      .mockResolvedValue({ data: { connection_type: connectionType }, error: null }),
  };
  mocks.from.mockReturnValue(query);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue(session);
  mocks.createClient.mockResolvedValue({ from: mocks.from, rpc: mocks.rpc });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.audit.mockResolvedValue(undefined);
  mocks.rpc.mockResolvedValue({ data: null, error: null });
  cameraRow('rtsp');
});

describe('POST /api/ui/cameras/room', () => {
  it('requires a session before rate limiting or database access', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await post()).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('rejects staff before rate limiting or database access', async () => {
    mocks.getSession.mockResolvedValue({ ...session, role: 'staff' });
    const response = await post();
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Only an admin can move cameras.', code: 'forbidden' },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('rejects cross-origin requests before looking up a session', async () => {
    const response = await post(body, 'https://evil.example');
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'csrf' } });
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('honours the rate limiter before database access', async () => {
    const limited = new Response(null, { status: 429 });
    mocks.checkRateLimit.mockResolvedValue(limited);
    expect(await post()).toBe(limited);
    expect(mocks.checkRateLimit).toHaveBeenCalledExactlyOnceWith({}, session.userId);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it.each([
    { ...body, camera_id: 'bad' },
    { ...body, room_id: 'bad' },
    { ...body, frame_egress_acknowledged: true },
  ])('rejects invalid or extra fields before a write: %j', async (value) => {
    const response = await post(value);
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'validation_error' } });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('bounds the body to 1024 bytes before parsing fields', async () => {
    const response = await post({ ...body, padding: 'x'.repeat(1024) });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Request body too large', code: 'payload_too_large' },
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('maps malformed JSON through the validation responder', async () => {
    const response = await POST(request('{broken'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'bad_json' } });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(['webcam', 'phone'])('refuses a retired %s before writing or auditing', async (type) => {
    cameraRow(type);
    const response = await post();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        code: 'camera_retired',
        message:
          'Webcams and phones used as cameras in a web browser are no longer supported, so this camera can’t be placed in a room. Remove it instead.',
      },
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    [
      "conflict: review this camera's pending detections before moving or removing it",
      409,
      'conflict',
      "Review this camera's pending detections before moving or removing it",
    ],
    [
      'forbidden: a camera cannot be assigned to a reserved room',
      403,
      'forbidden',
      'A camera cannot be assigned to a reserved room',
    ],
    [
      'conflict: Pantry already has a camera. Replace it or choose another room.',
      409,
      'room_has_camera',
      'Pantry already has a camera. Replace it or choose another room.',
    ],
  ])(
    'maps the RPC refusal %s without losing its useful message',
    async (message, status, code, text) => {
      mocks.rpc.mockResolvedValue({ data: null, error: { message } });
      const response = await post();
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ ok: false, error: { code, message: text } });
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );

  it('moves only through set_room_camera, audits the room, and returns scalar IDs', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: body });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_room_camera', {
      p_id: ROOM_ID,
      p_camera_id: CAMERA_ID,
    });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(session, 'room_camera_set', {
      target_type: 'room',
      target_id: ROOM_ID,
      metadata: { camera_id: CAMERA_ID, source: 'camera_hub' },
    });
  });
});
