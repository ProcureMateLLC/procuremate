import { beforeEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
const mocks = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn(), limited: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: mocks.rpc }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limited,
  rateLimiters: { standard: 'standard' },
}));
import { POST } from '../route';
const body = {
  camera_id: '11111111-1111-4111-8111-111111111111',
  clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
};
function post(data: unknown = body, origin = 'http://test') {
  return POST(
    new Request('http://test/api/ui/cameras/clip-consent', {
      method: 'POST',
      headers: { host: 'test', origin, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    }) as NextRequest,
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'owner' });
  mocks.rpc.mockResolvedValue({ data: { ignored: true }, error: null });
  mocks.limited.mockResolvedValue(null);
});
it('checks origin before session or database access', async () => {
  expect((await post(body, 'https://evil.example')).status).toBe(403);
  expect(mocks.session).not.toHaveBeenCalled();
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('requires a session', async () => {
  mocks.session.mockResolvedValue(null);
  expect((await post()).status).toBe(401);
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('refuses staff before a database call', async () => {
  mocks.session.mockResolvedValue({ role: 'staff' });
  expect((await post()).status).toBe(403);
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('retains a per-user rate limit', async () => {
  mocks.limited.mockResolvedValue(new Response(null, { status: 429 }));
  expect((await post()).status).toBe(429);
  expect(mocks.limited).toHaveBeenCalledWith('standard', 'user');
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('refuses extra keys', async () => {
  expect((await post({ ...body, organization_id: 'another-org' })).status).toBe(422);
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('bounds the body before parsing', async () => {
  expect((await post({ ...body, padding: 'x'.repeat(1100) })).status).toBe(413);
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('refuses an outdated notice', async () => {
  const res = await post({ ...body, clip_consent_version: 'clips-old-1' });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: 'clip_consent_outdated' } });
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('maps setup conflict without changing its meaning', async () => {
  mocks.rpc.mockResolvedValue({
    data: null,
    error: { message: 'conflict: finish camera setup first' },
  });
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { message: 'Finish camera setup first' } });
});
it('records the current version through the session-scoped writer and returns only the camera id', async () => {
  const res = await post();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, data: { camera_id: body.camera_id } });
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('record_camera_clip_consent', {
    p_camera_id: body.camera_id,
    p_consent_version: CAMERA_CLIP_CONSENT_VERSION,
  });
});
