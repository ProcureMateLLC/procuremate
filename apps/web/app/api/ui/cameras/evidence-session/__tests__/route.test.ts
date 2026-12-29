import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyBridgeAssertion, verifyEvidenceAssertion } from '@/lib/camera/bridge-session';

const { session, capability, from, limited } = vi.hoisted(() => ({
  session: vi.fn(),
  capability: vi.fn(),
  from: vi.fn(),
  limited: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: session }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: capability }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: limited, rateLimiters: { standard: {} } }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'evidence-test-secret' }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({ from }) }));
import { POST } from '../route';

const agent = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const user = '33333333-3333-4333-8333-333333333333';
const other = '44444444-4444-4444-8444-444444444444';
const camera = '55555555-5555-4555-8555-555555555555';
const successor = '66666666-6666-4666-8666-666666666666';
const requestId = 'event-request_123';
const event = {
  id: other,
  organization_id: org,
  agent_ref: agent,
  agent_request_id: requestId,
  status: 'approved',
  camera_id: camera,
};
const actor = { userId: user, organizationId: org, role: 'staff' };
let filters: Map<string, unknown>;
let rows: Record<string, Record<string, unknown>[]>;
let queries: { table: string; columns: string; filters: Map<string, unknown> }[];
let failureAt: 'event' | 'original' | 'camera' | 'successor' | undefined;

function request(
  body: unknown = { agent_id: agent, agent_request_id: requestId },
  origin = 'https://www.procuremateai.com',
) {
  return new Request('https://www.procuremateai.com/api/ui/cameras/evidence-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Host: 'www.procuremateai.com' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  session.mockResolvedValue(actor);
  capability.mockResolvedValue(true);
  limited.mockResolvedValue(null);
  filters = new Map();
  queries = [];
  failureAt = undefined;
  rows = {
    inference_results: [{ ...event }],
    agents: [
      { id: agent, organization_id: org, status: 'online' },
      { id: successor, organization_id: org, status: 'online' },
    ],
    cameras: [{ id: camera, organization_id: org, agent_ref: agent }],
  };
  from.mockImplementation((table: string) => {
    const read = {
      table,
      columns: '',
      filters: table === 'inference_results' ? filters : new Map<string, unknown>(),
    };
    queries.push(read);
    const query = {
      select: (columns: string) => {
        read.columns = columns;
        return query;
      },
      eq: (key: string, value: unknown) => {
        read.filters.set(key, value);
        return query;
      },
      maybeSingle: () => {
        const target =
          table === 'inference_results'
            ? 'event'
            : table === 'cameras'
              ? 'camera'
              : read.filters.get('id') === agent
                ? 'original'
                : 'successor';
        if (target === failureAt) {
          return Promise.resolve({
            data: null,
            error: { code: 'XX000', message: `synthetic ${target} read failed` },
          });
        }
        const row = rows[table]?.find((candidate) =>
          [...read.filters].every(([key, value]) => candidate[key] === value),
        );
        return Promise.resolve({
          data: row
            ? Object.fromEntries(
                read.columns.split(',').map((column) => [column.trim(), row[column.trim()]]),
              )
            : null,
          error: null,
        });
      },
    };
    return query;
  });
});

describe('POST /api/ui/cameras/evidence-session', () => {
  it('binds a revoked Helper event to the verified current owner in the same org', async () => {
    rows.agents![0]!.status = 'revoked';
    rows.cameras![0]!.agent_ref = successor;

    const response = await POST(request());
    const body = (await response.json()) as { data: { assertion: string; expires_at: string } };

    expect(response.status).toBe(200);
    expect(verifyEvidenceAssertion(body.data.assertion, 'evidence-test-secret')).toMatchObject({
      agent_id: successor,
      organization_id: org,
      user_id: user,
      agent_request_id: requestId,
    });
    expect(queries).toHaveLength(4);
    expect(queries[0]!.columns).toBe('id, camera_id');
    for (const query of queries) expect(query.filters.get('organization_id')).toBe(org);
    expect(
      queries.filter((query) => query.table === 'agents').map((query) => query.filters.get('id')),
    ).toEqual([agent, successor]);
    expect(queries.find((query) => query.table === 'cameras')!.filters.get('id')).toBe(camera);
  });

  it.each(['missing', 'foreign'] as const)(
    'keeps the original grant when the camera is %s',
    async (kind) => {
      rows.agents![0]!.status = 'revoked';
      rows.cameras =
        kind === 'missing' ? [] : [{ id: camera, organization_id: other, agent_ref: successor }];

      const response = await POST(request());
      const body = (await response.json()) as { data: { assertion: string } };

      expect(response.status).toBe(200);
      expect(verifyEvidenceAssertion(body.data.assertion, 'evidence-test-secret')?.agent_id).toBe(
        agent,
      );
    },
  );

  it.each(['missing', 'foreign', 'null-status', 'revoked'] as const)(
    'keeps the original grant when its successor is %s',
    async (kind) => {
      rows.agents![0]!.status = 'revoked';
      rows.cameras![0]!.agent_ref = successor;
      rows.agents = [
        rows.agents![0]!,
        ...(kind === 'missing'
          ? []
          : [
              {
                id: successor,
                organization_id: kind === 'foreign' ? other : org,
                status: kind === 'null-status' ? null : kind === 'revoked' ? 'revoked' : 'online',
              },
            ]),
      ];

      const response = await POST(request());
      const body = (await response.json()) as { data: { assertion: string } };

      expect(response.status).toBe(200);
      expect(verifyEvidenceAssertion(body.data.assertion, 'evidence-test-secret')?.agent_id).toBe(
        agent,
      );
    },
  );

  it.each(['missing', 'null-status'] as const)(
    'keeps the original grant when the original Helper is %s',
    async (kind) => {
      rows.cameras![0]!.agent_ref = successor;
      rows.agents =
        kind === 'missing'
          ? [rows.agents![1]!]
          : [{ id: agent, organization_id: org, status: null }, rows.agents![1]!];

      const response = await POST(request());
      const body = (await response.json()) as { data: { assertion: string } };

      expect(response.status).toBe(200);
      expect(verifyEvidenceAssertion(body.data.assertion, 'evidence-test-secret')?.agent_id).toBe(
        agent,
      );
    },
  );

  it.each(['event', 'original', 'camera', 'successor'] as const)(
    'does not mint a grant when the %s read fails',
    async (target) => {
      rows.agents![0]!.status = 'revoked';
      rows.cameras![0]!.agent_ref = successor;
      failureAt = target;

      const response = await POST(request());

      expect(response.status).toBe(500);
      const body = (await response.json()) as {
        ok: boolean;
        data?: unknown;
        error: { code: string };
      };
      expect(body.ok).toBe(false);
      expect(body.data).toBeUndefined();
      expect(body.error.code).toBe('internal');
    },
  );

  it('returns 404 without looking for a successor when the event is missing', async () => {
    rows.inference_results = [];

    const response = await POST(request());

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
    expect(from).toHaveBeenCalledExactlyOnceWith('inference_results');
  });

  it('lets a staff reviewer view one accepted event without setup access', async () => {
    const response = await POST(request());
    const body = (await response.json()) as { data: { assertion: string; expires_at: string } };
    expect(response.status).toBe(200);
    expect(capability).toHaveBeenCalledWith(expect.anything(), user, 'vision.accept');
    expect(from).toHaveBeenCalledWith('inference_results');
    expect(filters).toEqual(
      new Map([
        ['organization_id', org],
        ['agent_ref', agent],
        ['agent_request_id', requestId],
      ]),
    );
    expect(verifyEvidenceAssertion(body.data.assertion, 'evidence-test-secret')).toMatchObject({
      agent_id: agent,
      organization_id: org,
      user_id: user,
      agent_request_id: requestId,
    });
    expect(verifyBridgeAssertion(body.data.assertion, 'evidence-test-secret')).toBeNull();
  });

  it.each([
    { agent_id: other, agent_request_id: requestId },
    { agent_id: agent, agent_request_id: 'another-event' },
  ])('refuses an unowned event/helper combination: %j', async (body) => {
    const response = await POST(request(body));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('refuses a result from another organization', async () => {
    session.mockResolvedValue({ ...actor, organizationId: other });
    expect((await POST(request())).status).toBe(404);
    expect(filters.get('organization_id')).toBe(other);
  });

  it('requires an authenticated session', async () => {
    session.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(401);
    expect(capability).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('refuses reviewers without the capability before reading any event', async () => {
    capability.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(403);
    expect(from).not.toHaveBeenCalled();
  });

  it('rejects cross-origin requests before authentication or reads', async () => {
    expect((await POST(request(undefined, 'https://unrelated.example'))).status).toBe(403);
    expect(session).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('honors the rate limiter before capability and event reads', async () => {
    limited.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(capability).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it.each([
    { agent_id: agent, agent_request_id: '../event' },
    { agent_id: agent, agent_request_id: requestId, scope: 'setup' },
  ])('rejects unsafe or undeclared request data: %j', async (body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(from).not.toHaveBeenCalled();
  });
});
