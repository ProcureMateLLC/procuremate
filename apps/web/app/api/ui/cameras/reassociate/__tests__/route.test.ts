import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { cameraReconnectSnapshot } from '@/lib/cameras/reassociation';

const { session, rpc } = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
import { POST } from '../route';

const id = (n: number) => `b5600000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const snapshot = (ip: string) =>
  cameraReconnectSnapshot({
    ip_address: ip,
    mac_address: null,
    rtsp_url: null,
    onvif_service_url: null,
    onvif_profile_token: null,
    status: 'discovered',
    room_id: null,
    device_info: { agent_identity: `ip:${ip}` },
  });
const body = {
  request_id: id(1),
  agent_id: id(2),
  saved_camera_id: id(3),
  candidate_camera_id: id(4),
  expected_saved: snapshot('192.168.1.1'),
  expected_candidate: snapshot('192.168.1.2'),
  local_connection: {
    ip: '192.168.1.2',
    identity_key: 'ip:192.168.1.2',
    mac: null,
    onvif_epr: null,
    rtsp_port: 554,
    rtsp_scheme: 'rtsp',
    rtsp_path: '/stream1',
  },
};
const post = (value: unknown = body, origin = 'http://test') =>
  POST(
    new Request('http://test/api/ui/cameras/reassociate', {
      method: 'POST',
      headers: { host: 'test', origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    }) as NextRequest,
  );
beforeEach(() => {
  session.mockReset().mockResolvedValue({ userId: 'owner', organizationId: 'org', role: 'owner' });
  rpc.mockReset().mockResolvedValue({ data: { request_id: id(1) }, error: null });
});
describe('reassociate camera route', () => {
  it('commits through exactly one session-scoped transaction', async () => {
    expect((await post()).status).toBe(200);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('reassociate_saved_camera', {
      p_request_id: body.request_id,
      p_agent_id: body.agent_id,
      p_saved_camera_id: body.saved_camera_id,
      p_candidate_camera_id: body.candidate_camera_id,
      p_expected_saved: body.expected_saved,
      p_expected_candidate: body.expected_candidate,
      p_local_connection: body.local_connection,
    });
  });
  it('refuses a foreign origin before any auth or write', async () => {
    expect((await post(body, 'https://evil.test')).status).toBe(403);
    expect(session).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each([null, { userId: 'staff', role: 'staff' }])(
    'refuses unauthorized sessions',
    async (value) => {
      session.mockResolvedValue(value);
      expect([401, 403]).toContain((await post()).status);
      expect(rpc).not.toHaveBeenCalled();
    },
  );
  it('fails closed when the migration is unavailable', async () => {
    rpc.mockResolvedValue({ error: { code: 'PGRST202', message: 'missing' } });
    expect((await post()).status).toBe(503);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('rejects imagery, credentials, and oversized payloads', async () => {
    expect((await post({ ...body, image: 'base64' })).status).toBe(422);
    expect(
      (await post({ ...body, local_connection: { ...body.local_connection, password: 'secret' } }))
        .status,
    ).toBe(422);
    expect((await post({ ...body, data: 'x'.repeat(17000) })).status).toBe(413);
    expect(rpc).not.toHaveBeenCalled();
  });
});
