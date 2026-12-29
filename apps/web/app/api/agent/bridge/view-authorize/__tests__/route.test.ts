import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBridgeAssertion, createCameraViewAssertion } from '@/lib/camera/bridge-session';

const { auth, read, eq, from, userSelect, userEq, userIs, userRead } = vi.hoisted(() => ({
  auth: vi.fn(),
  read: vi.fn(),
  eq: vi.fn(),
  from: vi.fn(),
  userSelect: vi.fn(),
  userEq: vi.fn(),
  userIs: vi.fn(),
  userRead: vi.fn(),
}));
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: auth }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => null, rateLimiters: { standard: {} } }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'view-test-secret' }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from }),
}));
import { POST } from '../route';

const agent = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const user = '33333333-3333-4333-8333-333333333333';
const camera = '44444444-4444-4444-8444-444444444444';
const owner = '55555555-5555-4555-8555-555555555555';
const input = {
  agent_id: agent,
  organization_id: org,
  user_id: user,
  camera_id: camera,
  owner_agent_id: owner,
};
const row = {
  id: camera,
  organization_id: org,
  agent_ref: owner,
  status: 'active',
  device_info: {},
  ip_address: '10.0.0.4',
  mac_address: '02:00:00:00:00:04',
};

function request(assertion = createCameraViewAssertion(input, 'view-test-secret').assertion) {
  return new Request('https://www.procuremateai.com/api/agent/bridge/view-authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assertion }),
  }) as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-08T12:00:00.000Z'));
  auth.mockResolvedValue({ agentId: agent, organizationId: org });
  read.mockResolvedValue({ data: row, error: null });
  const query = { select: () => query, eq, maybeSingle: read };
  eq.mockReturnValue(query);
  userRead.mockResolvedValue({ data: { role: 'owner' }, error: null });
  const userQuery = { select: userSelect, eq: userEq, is: userIs, maybeSingle: userRead };
  userSelect.mockReturnValue(userQuery);
  userEq.mockReturnValue(userQuery);
  userIs.mockReturnValue(userQuery);
  from.mockImplementation((table: string) => {
    if (table === 'users') return userQuery;
    if (table === 'cameras') return query;
    throw new Error(`Unexpected table: ${table}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function expectCurrentActorRead() {
  expect(userSelect).toHaveBeenCalledWith('role');
  expect(userEq.mock.calls).toEqual([
    ['id', user],
    ['organization_id', org],
  ]);
  expect(userIs).toHaveBeenCalledWith('removed_at', null);
  expect(userRead).toHaveBeenCalledOnce();
}

describe('camera view authorization', () => {
  it('returns text identity only and leaves an offline counting owner unchanged', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        camera_id: camera,
        owner_agent_id: owner,
        ip: row.ip_address,
        mac: row.mac_address,
        onvif_epr: null,
        expires_at: expect.any(String) as unknown,
      },
    });
    expect(eq.mock.calls).toEqual([
      ['organization_id', org],
      ['id', camera],
      ['connection_type', 'rtsp'],
    ]);
    expect(from.mock.calls).toEqual([['users'], ['cameras']]);
    expectCurrentActorRead();
  });

  it.each(['owner', 'manager'])(
    'keeps the %s view response unchanged after membership verification',
    async (role) => {
      userRead.mockResolvedValue({ data: { role }, error: null });

      const response = await POST(request());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        data: {
          camera_id: camera,
          owner_agent_id: owner,
          ip: row.ip_address,
          mac: row.mac_address,
          onvif_epr: null,
          expires_at: '2026-10-08T12:05:00.000Z',
        },
      });
      expect(from.mock.calls).toEqual([['users'], ['cameras']]);
      expectCurrentActorRead();
    },
  );

  it.each([
    { reason: 'removed membership', data: null },
    { reason: 'membership only in another workspace', data: null },
    { reason: 'staff demotion', data: { role: 'staff' } },
    { reason: 'unknown role', data: { role: 'admin' } },
    { reason: 'null role', data: { role: null } },
  ])('rejects $reason before reading the camera', async ({ data }) => {
    // A removed or foreign-workspace row is absent from this scoped lookup.
    userRead.mockResolvedValue({ data, error: null });

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'camera_view_rejected',
        message: 'View authorization expired or was rejected. Refresh camera setup.',
      },
    });
    expect(from.mock.calls).toEqual([['users']]);
    expect(read).not.toHaveBeenCalled();
    expectCurrentActorRead();
  });

  it('returns a sanitized internal error when membership cannot be read', async () => {
    userRead.mockResolvedValue({
      data: null,
      error: { message: 'membership lookup failed', code: 'XX000', details: '', hint: '' },
    });

    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'internal', message: 'Something went wrong on our end. Please try again.' },
    });
    expect(from.mock.calls).toEqual([['users']]);
    expect(read).not.toHaveBeenCalled();
    expectCurrentActorRead();
  });

  it('grants five minutes after owner verification even when setup was opened earlier', async () => {
    const { assertion } = createCameraViewAssertion(input, 'view-test-secret');
    vi.setSystemTime(new Date('2026-10-08T12:04:00.000Z'));
    read.mockImplementationOnce(() => {
      vi.setSystemTime(new Date('2026-10-08T12:04:02.345Z'));
      return Promise.resolve({ data: row, error: null });
    });

    const response = await POST(request(assertion));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { expires_at: '2026-10-08T12:09:02.345Z', owner_agent_id: owner },
    });
  });

  it('rejects an assertion that expires while the current owner is being checked', async () => {
    const { assertion } = createCameraViewAssertion(input, 'view-test-secret');
    vi.setSystemTime(new Date('2026-10-08T12:04:59.900Z'));
    read.mockImplementationOnce(() => {
      vi.setSystemTime(new Date('2026-10-08T12:05:00.000Z'));
      return Promise.resolve({ data: row, error: null });
    });

    const response = await POST(request(assertion));

    expect(read).toHaveBeenCalledOnce();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'camera_view_rejected' } });
  });

  it('rechecks ownership when a still-valid assertion is redeemed again', async () => {
    const { assertion } = createCameraViewAssertion(input, 'view-test-secret');
    expect((await POST(request(assertion))).status).toBe(200);
    vi.setSystemTime(new Date('2026-10-08T12:02:00.000Z'));
    read.mockResolvedValueOnce({ data: { ...row, agent_ref: user }, error: null });

    const response = await POST(request(assertion));

    expect(read).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'camera_view_rejected' } });
  });

  it('does not extend assertion redemption past its original expiry', async () => {
    const { assertion } = createCameraViewAssertion(input, 'view-test-secret');
    vi.setSystemTime(new Date('2026-10-08T12:04:59.900Z'));
    const granted = await POST(request(assertion));
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({
      data: { expires_at: '2026-10-08T12:09:59.900Z' },
    });
    vi.setSystemTime(new Date('2026-10-08T12:05:00.000Z'));

    const response = await POST(request(assertion));

    expect(read).toHaveBeenCalledOnce();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'camera_view_rejected' } });
  });

  it.each([{ organization_id: owner }, { agent_id: owner }, { owner_agent_id: agent }])(
    'rejects a grant for a different recipient/workspace or self-ownership: %j',
    async (changes) => {
      const assertion = createCameraViewAssertion(
        { ...input, ...changes },
        'view-test-secret',
      ).assertion;
      expect((await POST(request(assertion))).status).toBe(409);
      expect(read).not.toHaveBeenCalled();
      expect(from).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    { ...row, organization_id: owner },
    { ...row, agent_ref: agent },
    { ...row, agent_ref: user },
    { ...row, status: 'inactive' },
    { ...row, device_info: { setup_dismissed_at: '2026-09-26' } },
    { ...row, device_info: { reassociated_to: user } },
  ])('rejects a removed, foreign or changed-owner camera', async (data) => {
    read.mockResolvedValue({ data, error: null });
    expect((await POST(request())).status).toBe(409);
  });

  it('rejects expiry and full-setup grants without treating it as agent revocation', async () => {
    const expired = createCameraViewAssertion(input, 'view-test-secret', new Date(0));
    const setup = createBridgeAssertion(input, 'view-test-secret');
    for (const grant of [expired, setup]) {
      const response = await POST(request(grant.assertion));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'camera_view_rejected' } });
    }
    expect(read).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('keeps authentication outages distinct from rejected identity', async () => {
    auth.mockRejectedValueOnce(new Error('lookup unavailable'));
    expect((await POST(request())).status).toBe(503);
    auth.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });
});
