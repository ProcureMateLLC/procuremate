import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  agent: vi.fn(),
  userRpc: vi.fn(),
  agentRpc: vi.fn(),
  createClient: vi.fn(),
  createService: vi.fn(),
  rate: vi.fn(),
  unlocked: vi.fn(),
  plan: vi.fn(),
  env: {
    CAMERA_PHONE_SETUP_ENABLED: 'true',
    CAMERA_PHONE_SETUP_ORGANIZATION_IDS: '',
    SUPABASE_SERVICE_ROLE_KEY: 'only-a-unit-test-secret',
  },
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.user }));
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: mocks.agent }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.createService }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.rate, rateLimiters: { standard: {} } }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.unlocked }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: mocks.plan }));
vi.mock('@/lib/env', () => ({ getEnv: () => mocks.env }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import * as start from '@/app/api/mobile/cameras/setup-sessions/route';
import * as sessionRoute from '@/app/api/mobile/cameras/setup-sessions/[id]/route';
import * as agentRoute from '@/app/api/agent/cameras/setup-session/route';
import {
  createBridgeAssertion,
  createPhoneSetupAssertion,
  verifyPhoneSetupAssertion,
} from '../bridge-session';

const ids = {
  user: 'a5460002-0000-4000-8000-000000000001',
  org: 'a5460001-0000-4000-8000-000000000001',
  agent: 'a5460003-0000-4000-8000-000000000001',
  session: 'a5460007-0000-4000-8000-000000000001',
  authorization: 'a5460008-0000-4000-8000-000000000001',
};
const nonce = 'a'.repeat(64);
const actor = { user_id: ids.user, organization_id: ids.org, agent_id: ids.agent };
const receipt = {
  id: ids.session,
  agent_id: ids.agent,
  state: 'armed',
  expires_at: '2026-09-26T21:05:00+00:00',
  endpoint: null,
  prepared: null,
  committed_camera_id: null,
};
const context = { params: Promise.resolve({ id: ids.session }) };
function request(
  body?: unknown,
  version = String(MOBILE_API_VERSION),
  method = body === undefined ? 'GET' : 'POST',
): NextRequest {
  return new Request('https://app.procuremate.ai/api/mobile/cameras/setup-sessions', {
    method,
    headers: { 'Content-Type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as NextRequest;
}
function assertion(overrides: Partial<typeof actor> = {}) {
  return createPhoneSetupAssertion(
    { ...actor, ...overrides, session_id: ids.session, nonce, expires_at: receipt.expires_at },
    mocks.env.SUPABASE_SERVICE_ROLE_KEY,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-26T21:00:00Z'));
  mocks.env.CAMERA_PHONE_SETUP_ENABLED = 'true';
  mocks.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = '';
  mocks.user.mockResolvedValue({ userId: ids.user, organizationId: ids.org, role: 'owner' });
  mocks.agent.mockResolvedValue({ agentId: ids.agent, organizationId: ids.org });
  mocks.rate.mockResolvedValue(null);
  mocks.unlocked.mockResolvedValue(null);
  mocks.plan.mockResolvedValue({ allowed: true });
  mocks.createClient.mockResolvedValue({ rpc: mocks.userRpc });
  mocks.createService.mockReturnValue({ rpc: mocks.agentRpc });
  mocks.userRpc.mockResolvedValue({ data: receipt, error: null });
  mocks.agentRpc.mockResolvedValue({ data: receipt, error: null });
});
afterEach(() => vi.useRealTimers());

describe('phone camera setup route boundary', () => {
  it('lets an explicitly selected organization test setup while general access stays off', async () => {
    mocks.env.CAMERA_PHONE_SETUP_ENABLED = 'false';
    mocks.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = ` ${ids.org.toUpperCase()} `;
    expect(
      (await start.POST(request({ request_id: ids.session, agent_id: ids.agent, nonce }))).status,
    ).toBe(200);
    expect((await sessionRoute.GET(request(), context)).status).toBe(200);
    mocks.agentRpc.mockResolvedValueOnce({ data: null, error: null });
    const poll = await agentRoute.GET(request());
    expect(await poll.json()).toEqual({ ok: true, data: { session: null, cameras: [] } });
    expect(
      (await agentRoute.POST(request({ session_id: ids.session, action: 'revoke' }))).status,
    ).toBe(200);
  });
  it.each(['', 'a5460001-0000-4000-8000-000000000002'])(
    'keeps unlisted organizations and sessions unavailable with list %j',
    async (organizations) => {
      mocks.env.CAMERA_PHONE_SETUP_ENABLED = 'false';
      mocks.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = organizations;
      expect(
        (await start.POST(request({ request_id: ids.session, agent_id: ids.agent, nonce }))).status,
      ).toBe(503);
      expect((await sessionRoute.GET(request(), context)).status).toBe(503);
      expect(
        (await sessionRoute.POST(request({ monitoring_acknowledged: true }), context)).status,
      ).toBe(503);
      const poll = await agentRoute.GET(request());
      expect(await poll.json()).toEqual({ ok: true, data: { session: null } });
      expect(
        (await agentRoute.POST(request({ session_id: ids.session, action: 'revoke' }))).status,
      ).toBe(503);
      expect(mocks.userRpc).not.toHaveBeenCalled();
      expect(mocks.agentRpc).not.toHaveBeenCalled();
    },
  );
  it('rechecks selected organizations before committing an already-started session', async () => {
    mocks.env.CAMERA_PHONE_SETUP_ENABLED = 'false';
    mocks.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = ids.org;
    expect(
      (await start.POST(request({ request_id: ids.session, agent_id: ids.agent, nonce }))).status,
    ).toBe(200);
    mocks.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = '';
    expect(
      (await sessionRoute.POST(request({ monitoring_acknowledged: true }), context)).status,
    ).toBe(503);
    expect(mocks.userRpc.mock.calls.map(([name]) => name)).toEqual(['phone_camera_setup_start']);
  });
  it('stays disabled on both sides without touching the database', async () => {
    mocks.env.CAMERA_PHONE_SETUP_ENABLED = 'false';
    expect((await start.POST(request({}))).status).toBe(503);
    const poll = await agentRoute.GET(request());
    expect(poll.status).toBe(200);
    expect(await poll.json()).toEqual({ ok: true, data: { session: null } });
    expect((await agentRoute.POST(request({}))).status).toBe(503);
    expect(mocks.userRpc).not.toHaveBeenCalled();
    expect(mocks.agentRpc).not.toHaveBeenCalled();
  });
  it('checks sign-in, installed API version and role before accepting a setup request', async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await start.POST(request({}))).status).toBe(401);
    expect((await start.POST(request({}, '0'))).status).toBe(409);
    mocks.user.mockResolvedValueOnce({ userId: ids.user, organizationId: ids.org, role: 'staff' });
    expect((await start.POST(request({}))).status).toBe(403);
    expect(mocks.rate).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it('honors rate limits, workspace lock and camera allowance', async () => {
    mocks.rate.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await start.POST(request({}))).status).toBe(429);
    mocks.unlocked.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await start.POST(request({}))).status).toBe(402);
    mocks.plan.mockResolvedValueOnce({ allowed: false, message: 'Choose Pro.' });
    expect((await start.POST(request({}))).status).toBe(403);
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });
  it('stores only a nonce hash and signs the exact session for the current actor', async () => {
    const response = await start.POST(
      request({ request_id: ids.session, agent_id: ids.agent, nonce }),
    );
    expect(response.status).toBe(200);
    expect(mocks.userRpc).toHaveBeenCalledWith('phone_camera_setup_start', {
      p_request_id: ids.session,
      p_agent_id: ids.agent,
      p_nonce_hash: createHash('sha256').update(nonce).digest('hex'),
    });
    const body = (await response.json()) as { data: { assertion: string } };
    expect(
      verifyPhoneSetupAssertion(body.data.assertion, mocks.env.SUPABASE_SERVICE_ROLE_KEY),
    ).toMatchObject({ ...actor, nonce, session_id: ids.session });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.createService).not.toHaveBeenCalled();
  });
  it('rejects credentials, imagery and caller-selected tenant fields', async () => {
    for (const extra of [
      { password: 'no-relay' },
      { image: 'no-image' },
      { organization_id: ids.org },
    ]) {
      expect(
        (
          await start.POST(
            request({ request_id: ids.session, agent_id: ids.agent, nonce, ...extra }),
          )
        ).status,
      ).toBe(422);
    }
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });
  it('uses only the authenticated user client for read, cancel and commit', async () => {
    expect((await sessionRoute.GET(request(), context)).status).toBe(200);
    expect(
      (await sessionRoute.DELETE(request(undefined, undefined, 'DELETE'), context)).status,
    ).toBe(200);
    expect(
      (await sessionRoute.POST(request({ monitoring_acknowledged: false }), context)).status,
    ).toBe(422);
    expect(
      (await sessionRoute.POST(request({ monitoring_acknowledged: true }), context)).status,
    ).toBe(200);
    expect(mocks.userRpc.mock.calls.map(([name]) => name)).toEqual([
      'phone_camera_setup_session',
      'phone_camera_setup_revoke',
      'phone_camera_setup_commit',
    ]);
    expect(mocks.createService).not.toHaveBeenCalled();
  });
  it('says the room already has a camera when the commit refuses it', async () => {
    mocks.userRpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'P0001',
        message: 'conflict: Pantry already has a camera. Replace it or choose another room.',
      },
    });
    const response = await sessionRoute.POST(request({ monitoring_acknowledged: true }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        code: 'room_has_camera',
        message: 'Pantry already has a camera. Replace it or choose another room.',
      },
    });
  });
  it('refuses an oversized request before storing any data', async () => {
    expect((await start.POST(request({ nonce: 'x'.repeat(5000) }))).status).toBe(413);
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });
});

describe('facility Helper setup routes', () => {
  it('lists only available cameras belonging to this exact tenant and Helper', async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({
        error: null,
        data: [
          {
            id: ids.authorization,
            ip_address: '192.168.1.50',
            device_info: { agent_identity: 'mac:AA:BB:CC:DD:EE:FF' },
          },
          {
            id: 'hidden',
            ip_address: '192.168.1.51',
            device_info: { agent_identity: 'ip:192.168.1.51', setup_dismissed_at: '2026-09-26' },
          },
          {
            id: 'removed',
            ip_address: '192.168.1.52',
            device_info: { agent_identity: 'ip:192.168.1.52', removed_at: '2026-09-26' },
          },
          {
            id: 'retired',
            ip_address: '192.168.1.53',
            device_info: { agent_identity: 'ip:192.168.1.53', reassociated_to: ids.authorization },
          },
        ],
      }),
    };
    mocks.createService.mockReturnValue({
      rpc: mocks.agentRpc,
      from: vi.fn().mockReturnValue(query),
    });
    const response = await agentRoute.GET(request());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: { cameras: unknown[] } }).data.cameras).toEqual([
      { id: ids.authorization, ip: '192.168.1.50', identity_key: 'mac:AA:BB:CC:DD:EE:FF' },
    ]);
    expect(query.eq.mock.calls).toEqual([
      ['organization_id', ids.org],
      ['agent_ref', ids.agent],
      ['connection_type', 'rtsp'],
      ['status', 'discovered'],
    ]);
    expect(query.is).toHaveBeenCalledWith('room_id', null);
  });
  it('returns no camera list for an expired or committed receipt', async () => {
    mocks.agentRpc.mockResolvedValueOnce({ data: { ...receipt, state: 'committed' }, error: null });
    const response = await agentRoute.GET(request());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: { cameras: unknown[] } }).data.cameras).toEqual([]);
  });

  it('distinguishes missing identity from an unavailable authentication store', async () => {
    mocks.agent.mockResolvedValueOnce(null);
    expect((await agentRoute.GET(request())).status).toBe(401);
    mocks.agent.mockRejectedValueOnce(new Error('unavailable'));
    expect((await agentRoute.GET(request())).status).toBe(503);
    expect(mocks.agentRpc).not.toHaveBeenCalled();
  });
  it('polls only the authenticated tenant and Helper; callers cannot choose either', async () => {
    mocks.agentRpc.mockResolvedValueOnce({ data: null, error: null });
    expect((await agentRoute.GET(request())).status).toBe(200);
    expect(mocks.agentRpc).toHaveBeenCalledWith('agent_phone_camera_setup_session', {
      p_agent_id: ids.agent,
      p_organization_id: ids.org,
    });
    const foreign = new Request(
      'https://app.procuremate.ai/api/agent/cameras/setup-session?agent_id=other',
    ) as NextRequest;
    expect((await agentRoute.GET(foreign)).status).toBe(422);
  });
  it.each(['wrong_helper', 'wrong_tenant', 'desktop', 'expired'])(
    'rejects %s assertion without unlinking the Helper',
    async (kind) => {
      let signed =
        kind === 'wrong_helper'
          ? assertion({ agent_id: ids.authorization })
          : kind === 'wrong_tenant'
            ? assertion({ organization_id: ids.authorization })
            : assertion();
      if (kind === 'desktop')
        signed = createBridgeAssertion(actor, mocks.env.SUPABASE_SERVICE_ROLE_KEY).assertion;
      if (kind === 'expired') vi.setSystemTime(new Date(receipt.expires_at));
      expect(
        (
          await agentRoute.POST(
            request({
              session_id: ids.session,
              action: 'authorize',
              authorization_id: ids.authorization,
              assertion: signed,
            }),
          )
        ).status,
      ).toBe(409);
      expect(mocks.agentRpc).not.toHaveBeenCalled();
    },
  );
  it('consumes the nonce through the scoped database operation, never storing the assertion', async () => {
    expect(
      (
        await agentRoute.POST(
          request({
            session_id: ids.session,
            action: 'authorize',
            authorization_id: ids.authorization,
            assertion: assertion(),
          }),
        )
      ).status,
    ).toBe(200);
    expect(mocks.agentRpc).toHaveBeenCalledWith('agent_phone_camera_setup_update', {
      p_agent_id: ids.agent,
      p_organization_id: ids.org,
      p_session_id: ids.session,
      p_action: 'authorize',
      p_payload: {
        nonce_hash: createHash('sha256').update(nonce).digest('hex'),
        authorization_id: ids.authorization,
      },
    });
  });
  it('maps revoked setup permission to a conflict, not a revoked Helper identity', async () => {
    mocks.agentRpc.mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'forbidden: camera setup requires a current administrator' },
    });
    expect(
      (
        await agentRoute.POST(
          request({
            session_id: ids.session,
            action: 'authorize',
            authorization_id: ids.authorization,
            assertion: assertion(),
          }),
        )
      ).status,
    ).toBe(409);
  });
});
