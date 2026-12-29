import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSessionMock, agentLookupMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  agentLookupMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'test-bridge-secret-with-enough-entropy' }),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: () => ({
        select: () => ({
          eq: () => ({ eq: () => ({ maybeSingle: agentLookupMock }) }),
        }),
      }),
    }),
}));

import { POST } from '../route';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

function request() {
  return new Request('https://www.procuremateai.com/api/ui/cameras/bridge-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://www.procuremateai.com',
    },
    body: JSON.stringify({ agent_id: AGENT_ID }),
  });
}

beforeEach(() => {
  getSessionMock.mockReset();
  agentLookupMock.mockReset();
  getSessionMock.mockResolvedValue({
    userId: '33333333-3333-4333-8333-333333333333',
    organizationId: '22222222-2222-4222-8222-222222222222',
    role: 'manager',
  });
  agentLookupMock.mockResolvedValue({ data: { id: AGENT_ID }, error: null });
});

describe('POST /api/ui/cameras/bridge-session', () => {
  it('issues an assertion only for a helper owned by the signed-in workspace', async () => {
    const response = await POST(request());
    const body = (await response.json()) as {
      ok: boolean;
      data: { assertion: string; expires_at: string };
    };

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.assertion.split('.')).toHaveLength(2);
    expect(new Date(body.data.expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('returns a safe, actionable mismatch without an assertion', async () => {
    agentLookupMock.mockResolvedValue({ data: null, error: null });

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        message: 'This camera runtime is linked to another workspace.',
        code: 'wrong_workspace',
      },
    });
  });

  it('rejects staff before reading helper ownership', async () => {
    getSessionMock.mockResolvedValue({
      userId: '33333333-3333-4333-8333-333333333333',
      organizationId: '22222222-2222-4222-8222-222222222222',
      role: 'staff',
    });

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(agentLookupMock).not.toHaveBeenCalled();
  });
});
