import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionUnavailableError } from '@/lib/auth/session-unavailable';

const { session, createClient, from, select, limited, serviceRole } = vi.hoisted(() => ({
  session: vi.fn(),
  createClient: vi.fn(),
  from: vi.fn(),
  select: vi.fn(),
  limited: vi.fn(),
  serviceRole: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: session }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: limited, rateLimiters: { standard: {} } }));
vi.mock('@/lib/supabase/server', () => ({ createClient }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: serviceRole }));

import { GET } from '../route';

const agentId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';
const otherId = '44444444-4444-4444-8444-444444444444';
const cameraId = '55555555-5555-4555-8555-555555555555';
const actor = { userId, organizationId, role: 'staff' };
const camera = {
  id: cameraId,
  organization_id: organizationId,
  agent_ref: agentId,
  connection_type: 'rtsp',
  status: 'active',
  device_info: {} as Record<string, unknown> | null,
};
let rows: (typeof camera)[];
let filters: Map<string, unknown>;
let read: ReturnType<typeof vi.fn>;

function request(query = `agentId=${agentId}`) {
  return new Request(`https://www.procuremateai.com/api/ui/cameras/live-access?${query}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  session.mockResolvedValue(actor);
  limited.mockResolvedValue(null);
  rows = [camera];
  filters = new Map();
  read = vi.fn((limit: number) =>
    Promise.resolve({
      data: rows
        .filter((row) =>
          [...filters].every(([key, value]) => row[key as keyof typeof camera] === value),
        )
        .slice(0, limit),
      error: null,
    }),
  );
  const query = {
    select: (columns: string) => {
      select(columns);
      return query;
    },
    eq: (key: string, value: unknown) => {
      filters.set(key, value);
      return query;
    },
    limit: read,
  };
  from.mockReturnValue(query);
  // No write methods are exposed by this session-bound client.
  createClient.mockResolvedValue({ from });
  serviceRole.mockImplementation(() => {
    throw new Error('Local live viewing must not use a service-role client');
  });
});

describe('GET /api/ui/cameras/live-access', () => {
  it.each(['staff', 'manager', 'owner'])(
    'permits %s read access without setup controls',
    async (role) => {
      session.mockResolvedValue({ ...actor, role });
      const response = await GET(request());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, data: { agentId, cameraIds: [cameraId] } });
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(limited).toHaveBeenCalledWith(expect.anything(), userId);
      expect(from).toHaveBeenCalledExactlyOnceWith('cameras');
      expect(select).toHaveBeenCalledWith('id,device_info');
      expect(serviceRole).not.toHaveBeenCalled();
    },
  );

  it('excludes foreign workspaces, different helpers and retired browser cameras', async () => {
    rows = [
      camera,
      { ...camera, id: otherId, organization_id: otherId },
      { ...camera, id: otherId, agent_ref: otherId },
      { ...camera, id: otherId, connection_type: 'webcam' },
      { ...camera, id: otherId, connection_type: 'phone' },
    ];

    expect(await (await GET(request())).json()).toEqual({
      ok: true,
      data: { agentId, cameraIds: [cameraId] },
    });
    expect(filters.get('organization_id')).toBe(organizationId);
    expect(filters.get('agent_ref')).toBe(agentId);
  });

  it('returns no access for a helper belonging only to another workspace', async () => {
    rows = [{ ...camera, organization_id: otherId, agent_ref: otherId }];
    expect(await (await GET(request(`agentId=${otherId}`))).json()).toEqual({
      ok: true,
      data: { agentId: otherId, cameraIds: [] },
    });
  });

  it('never grants paused, unconnected, removed, dismissed or reassociated cameras', async () => {
    rows = [
      { ...camera, device_info: null },
      { ...camera, id: otherId, status: 'paused' },
      { ...camera, id: otherId, status: 'discovered' },
      { ...camera, id: otherId, status: 'inactive' },
      { ...camera, id: otherId, device_info: { removed_at: '2026-10-09T15:00:00Z' } },
      { ...camera, id: otherId, device_info: { setup_dismissed_at: '2026-10-09T15:00:00Z' } },
      { ...camera, id: otherId, device_info: { reassociated_to: cameraId } },
    ];
    expect(await (await GET(request())).json()).toEqual({
      ok: true,
      data: { agentId, cameraIds: [cameraId] },
    });
  });

  it('requires authentication before looking up camera access', async () => {
    session.mockResolvedValue(null);
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(createClient).not.toHaveBeenCalled();
    expect(limited).not.toHaveBeenCalled();
  });

  it.each(['', 'agentId=not-an-id', 'agentId='])(
    'rejects invalid helper identity: %s',
    async (query) => {
      const response = await GET(request(query));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: 'validation_error' },
      });
      expect(createClient).not.toHaveBeenCalled();
    },
  );

  it('honors the standard read limiter before database access', async () => {
    limited.mockResolvedValue(new Response(null, { status: 429 }));
    const response = await GET(request());
    expect(response.status).toBe(429);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('fails closed rather than returning a partial grant over the limit', async () => {
    rows = Array.from({ length: 251 }, () => camera);
    const response = await GET(request());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'page_limit_exceeded' },
    });
  });

  it('does not reveal database error details or grant access after a failed read', async () => {
    read.mockResolvedValue({ data: rows, error: new Error('private database detail') });
    const response = await GET(request());
    const body: unknown = await response.json();
    expect(response.status).toBe(500);
    expect(body).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(JSON.stringify(body)).not.toContain('private database detail');
  });

  it('fails closed when session lookup is temporarily unavailable', async () => {
    session.mockRejectedValue(new SessionUnavailableError(new Error('session lookup failed')));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'session_unavailable' },
    });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(createClient).not.toHaveBeenCalled();
  });
});
