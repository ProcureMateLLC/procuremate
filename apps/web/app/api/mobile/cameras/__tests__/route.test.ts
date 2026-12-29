import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  isCameraPreviewer: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  loadMobileCameraStatus: vi.fn(),
  setLocationCamera: vi.fn(),
}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

/** The org-scoped `cameras` read the PATCH makes before it writes. */
function cameraRow(connectionType: string | null) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    maybeSingle: vi.fn(() =>
      Promise.resolve({
        data: connectionType === null ? null : { connection_type: connectionType },
        error: null,
      }),
    ),
  };
  client.from.mockReturnValue(chain);
  return chain;
}

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
// The same predicate the web camera page's `cameraAccessForSession` wraps,
// fed the same allowlist; mocked so the test proves the route asks it about
// THIS session's email rather than inventing a gate of its own.
vi.mock('@/lib/camera/availability', () => ({ isCameraPreviewer: mocks.isCameraPreviewer }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ CAMERA_PREVIEW_EMAILS: 'alex@example.com, tester@procuremateai.com' }),
}));
// Mocked only to prove the read never calls it: the web shows the camera hub
// to everyone signed in, locked workspace or not, and so does the phone.
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/cameras-load', () => ({
  loadMobileCameraStatus: mocks.loadMobileCameraStatus,
}));

vi.mock('@/lib/locations/writes', () => ({ setLocationCamera: mocks.setLocationCamera }));
import { GET, PATCH } from '../route';

const status = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  helper: {
    state: 'online',
    tone: 'is-pos',
    label: 'Online',
    title: 'Camera runtime is online — no cameras connected',
    description: 'The runtime is ready. Add a camera and select its shelf area.',
    version: '0.2.0',
    lastSeenAt: '2026-09-02T11:59:30.000Z',
  },
  cameras: [],
  coverage: { watching: 0, attention: 0, total: 0 },
  totalPendingReviews: 0,
  inferenceDisabled: false,
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/cameras', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    email: 'alex@example.com',
    organizationId: 'org-1',
    role: 'staff',
  });
  mocks.isCameraPreviewer.mockReturnValue(true);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileCameraStatus.mockResolvedValue(status);
  cameraRow('rtsp');
});

describe('GET /api/mobile/cameras', () => {
  it('serves the camera status for the caller org to staff, stamped with the server clock', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: status });
    expect(mocks.loadMobileCameraStatus).toHaveBeenCalledTimes(1);
    const [sb, organizationId, now, options] = mocks.loadMobileCameraStatus.mock
      .calls[0] as unknown[];
    expect(sb).toBe(client);
    expect(organizationId).toBe('org-1');
    expect(typeof now).toBe('string');
    expect(Number.isNaN(Date.parse(now as string))).toBe(false);
    expect(options).toEqual({ helperSetupEnabled: true });
  });

  it('decides the runtime line with the web page’s own rollout gate, for this session’s email', async () => {
    mocks.isCameraPreviewer.mockReturnValue(false);
    mocks.loadMobileCameraStatus.mockResolvedValue({ ...status, helper: null });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(mocks.isCameraPreviewer).toHaveBeenCalledWith(
      'alex@example.com',
      'alex@example.com, tester@procuremateai.com',
    );
    expect(mocks.loadMobileCameraStatus).toHaveBeenCalledWith(client, 'org-1', expect.any(String), {
      helperSetupEnabled: false,
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ...status, helper: null },
    });
  });

  it('refuses an unauthenticated caller before checking the version', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await GET(request('0'));

    expect(response.status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadMobileCameraStatus).not.toHaveBeenCalled();
  });

  it('refuses an out-of-date app before rate limiting', async () => {
    const response = await GET(request('0'));

    expect(response.status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadMobileCameraStatus).not.toHaveBeenCalled();
  });

  it('honours the rate limiter before reading anything', async () => {
    const limited = new Response(null, { status: 429 });
    mocks.checkRateLimit.mockResolvedValue(limited);

    const response = await GET(request());

    expect(response).toBe(limited);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({}, 'user-1');
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileCameraStatus).not.toHaveBeenCalled();
  });

  it('does not billing-guard or role-gate a read', async () => {
    await GET(request());

    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(mocks.loadMobileCameraStatus).toHaveBeenCalledTimes(1);
  });

  it('answers a failed read with the error envelope', async () => {
    mocks.loadMobileCameraStatus.mockRejectedValue(new Error('Camera status could not be loaded'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ ok: false });
  });
});

const cameraId = '00000000-0000-4000-8000-000000000001';
const roomId = '00000000-0000-4000-8000-000000000002';
function assignment(body: unknown = { cameraId, roomId }, version = String(MOBILE_API_VERSION)) {
  return new Request('https://test/api/mobile/cameras', {
    method: 'PATCH',
    headers: { 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify(body),
  }) as NextRequest;
}
describe('PATCH /api/mobile/cameras', () => {
  it('blocks staff before database access', async () => {
    expect((await PATCH(assignment())).status).toBe(403);
    expect(mocks.setLocationCamera).not.toHaveBeenCalled();
  });
  it('uses the guarded tenant-bound room assignment RPC', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'user-1', role: 'manager' });
    expect((await PATCH(assignment())).status).toBe(200);
    expect(mocks.setLocationCamera).toHaveBeenCalledWith(client, roomId, cameraId);
  });
  it.each(['webcam', 'phone'])(
    'refuses to place a retired %s camera, in words the phone shows, before any write',
    async (connectionType) => {
      mocks.getSession.mockResolvedValue({
        userId: 'user-1',
        organizationId: 'org-1',
        role: 'manager',
      });
      const chain = cameraRow(connectionType);

      const response = await PATCH(assignment());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: {
          message:
            'Webcams and phones used as cameras in a web browser are no longer supported, so this camera can’t be placed in a room. Remove it from Cameras on the web.',
          code: 'camera_retired',
        },
      });
      // Read inside the caller's own organization, never by id alone.
      expect(client.from).toHaveBeenCalledWith('cameras');
      expect(chain.eq).toHaveBeenCalledWith('organization_id', 'org-1');
      expect(chain.eq).toHaveBeenCalledWith('id', cameraId);
      expect(mocks.setLocationCamera).not.toHaveBeenCalled();
    },
  );
  it('leaves an unknown camera id to the guarded RPC, which refuses it itself', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'user-1', role: 'manager' });
    cameraRow(null);
    expect((await PATCH(assignment())).status).toBe(200);
    expect(mocks.setLocationCamera).toHaveBeenCalledWith(client, roomId, cameraId);
  });
  it('rejects invalid assignment without a write', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'user-1', role: 'manager' });
    expect((await PATCH(assignment({ cameraId, roomId: 'wrong' }))).status).toBe(422);
    expect(mocks.setLocationCamera).not.toHaveBeenCalled();
  });
  it('blocks locked workspaces and incompatible apps', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'user-1', role: 'manager' });
    expect((await PATCH(assignment(undefined, '0'))).status).toBe(409);
    mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 }));
    expect((await PATCH(assignment())).status).toBe(402);
    expect(mocks.setLocationCamera).not.toHaveBeenCalled();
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
    'preserves the RPC refusal %s through the shared assignment seam',
    async (message, status, code, text) => {
      mocks.getSession.mockResolvedValue({
        userId: 'user-1',
        organizationId: 'org-1',
        role: 'manager',
      });
      mocks.setLocationCamera.mockRejectedValueOnce(new Error(message));

      const response = await PATCH(assignment());
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ ok: false, error: { code, message: text } });
    },
  );
});
