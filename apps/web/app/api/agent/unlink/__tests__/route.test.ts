import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashAgentToken } from '@/lib/agent/auth';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  checkRateLimit: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: mocks.from }),
}));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.3.0',
    isVersionSupported: (version: string) => version === '0.3.0',
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));
vi.mock('@/lib/observability/request-id', () => ({
  REQUEST_ID_HEADER: 'x-request-id',
  setRequestScope: vi.fn(),
}));
vi.mock('@/lib/observability/request-context', () => ({ enterRequestContext: vi.fn() }));

import { POST } from '../route';

interface AgentRow {
  id: string;
  organization_id: string;
  status: string;
  token_hash: string | null;
  pairing_code: string | null;
  pairing_expires_at: string | null;
  agent_version: string;
}
interface Filter {
  operation: 'eq' | 'neq' | 'not';
  column: string;
  value: unknown;
}
interface Query {
  table: string;
  filters: Filter[];
  update?: Partial<AgentRow>;
}
let agents: AgentRow[];
let queries: Query[];
let authError: { message: string } | null;
let updateError: { message: string } | null;

function storedAgent(id: string, organizationId: string, token: string): AgentRow {
  return {
    id,
    organization_id: organizationId,
    status: 'online',
    token_hash: hashAgentToken(token),
    pairing_code: 'old-pairing-code',
    pairing_expires_at: '2026-10-18T12:00:00Z',
    agent_version: '0.3.0',
  };
}

function query(table: string) {
  const record: Query = { table, filters: [] };
  queries.push(record);
  if (table !== 'agents') throw new Error('Only agents may be accessed');
  const matches = (row: AgentRow) =>
    record.filters.every(({ operation, column, value }) => {
      const actual = row[column as keyof AgentRow];
      return operation === 'eq' ? actual === value : actual !== value;
    });
  const chain = {
    select: () => chain,
    eq: (column: string, value: unknown) => {
      record.filters.push({ operation: 'eq', column, value });
      return chain;
    },
    neq: (column: string, value: unknown) => {
      record.filters.push({ operation: 'neq', column, value });
      return chain;
    },
    not: (column: string, _operator: string, value: unknown) => {
      record.filters.push({ operation: 'not', column, value });
      return chain;
    },
    maybeSingle: () =>
      Promise.resolve({
        data: authError ? null : (agents.find(matches) ?? null),
        error: authError,
      }),
    update: (patch: Partial<AgentRow>) => {
      record.update = patch;
      return chain;
    },
    then: (resolve: (value: unknown) => unknown) => {
      if (!updateError && record.update) {
        for (const row of agents.filter(matches)) Object.assign(row, record.update);
      }
      return resolve({ data: null, error: updateError });
    },
  };
  return chain;
}

function request({
  token = 'own-token',
  version = '0.3.0',
  body,
}: { token?: string | null; version?: string; body?: string } = {}): NextRequest {
  return new Request('https://app.test/api/agent/unlink', {
    method: 'POST',
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      'x-procuremate-agent-version': version,
    },
    ...(body === undefined ? {} : { body }),
  }) as NextRequest;
}

function updates() {
  return queries.filter((entry) => entry.update !== undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  agents = [
    storedAgent('own-agent', 'own-org', 'own-token'),
    storedAgent('peer-agent', 'own-org', 'peer-token'),
    storedAgent('other-agent', 'other-org', 'other-token'),
    { ...storedAgent('revoked-agent', 'own-org', 'revoked-token'), status: 'revoked' },
  ];
  queries = [];
  authError = null;
  updateError = null;
  mocks.from.mockImplementation(query);
  mocks.checkRateLimit.mockResolvedValue(null);
});

describe('POST /api/agent/unlink', () => {
  it.each([null, 'unknown-token', 'revoked-token'])(
    'refuses the unauthenticated token %s',
    async (token) => {
      const response = await POST(request({ token }));

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { message: 'Unauthorized' },
      });
      expect(updates()).toEqual([]);
      expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    },
  );

  it('preserves a below-minimum identity with the retryable update response', async () => {
    const response = await POST(request({ version: '0.2.3' }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'helper_update_required' },
    });
    expect(updates()).toEqual([]);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('keeps an auth lookup failure retryable and never reaches a write', async () => {
    authError = { message: 'database unavailable' };
    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'agent_auth_unavailable',
        message: 'Agent authentication is temporarily unavailable.',
      },
    });
    expect(updates()).toEqual([]);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    '{malformed json',
    JSON.stringify({ agentId: 'other-agent', organizationId: 'other-org', status: 'online' }),
  ])('retires only the authenticated identity without consuming body %s', async (body) => {
    const untouched = structuredClone(agents.slice(1));
    const req = request({ body });
    const response = await POST(req);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { retired: true } });
    expect(req.bodyUsed).toBe(false);
    expect(mocks.checkRateLimit).toHaveBeenCalledExactlyOnceWith({}, 'own-agent');
    expect(updates()).toEqual([
      {
        table: 'agents',
        update: {
          status: 'revoked',
          token_hash: null,
          pairing_code: null,
          pairing_expires_at: null,
        },
        filters: [
          { operation: 'eq', column: 'id', value: 'own-agent' },
          { operation: 'eq', column: 'organization_id', value: 'own-org' },
          { operation: 'neq', column: 'status', value: 'revoked' },
        ],
      },
    ]);
    expect(agents[0]).toEqual({
      ...storedAgent('own-agent', 'own-org', 'own-token'),
      status: 'revoked',
      token_hash: null,
      pairing_code: null,
      pairing_expires_at: null,
    });
    expect(agents.slice(1)).toEqual(untouched);
    expect(mocks.logger.info).toHaveBeenCalledExactlyOnceWith(
      'camera agent retired its own workspace link',
      { agentId: 'own-agent', organizationId: 'own-org' },
    );
  });

  it('rejects a subsequent call made with the retired token', async () => {
    expect((await POST(request())).status).toBe(200);
    expect((await POST(request())).status).toBe(401);
    expect(updates()).toHaveLength(1);
  });

  it('returns the rate limiter response without touching the identity', async () => {
    const limited = new Response('slow down', { status: 429 });
    mocks.checkRateLimit.mockResolvedValue(limited);
    const original = structuredClone(agents);

    expect(await POST(request())).toBe(limited);
    expect(updates()).toEqual([]);
    expect(agents).toEqual(original);
  });

  it('returns a 500 envelope for an update error without reporting success', async () => {
    updateError = { message: 'private database detail' };
    const original = structuredClone(agents);
    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(agents).toEqual(original);
    expect(mocks.logger.info).not.toHaveBeenCalled();
  });

  it('returns a 500 envelope when the update client throws', async () => {
    mocks.from.mockImplementationOnce(query).mockImplementationOnce(() => {
      throw new Error('write transport unavailable');
    });
    const original = structuredClone(agents);

    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(agents).toEqual(original);
    expect(mocks.logger.info).not.toHaveBeenCalled();
  });
});
