import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/audit/log', () => ({ audit: mocks.audit }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => null, rateLimiters: { standard: {} } }));

import { PATCH } from '../route';

function request(body: unknown, origin = 'https://app.test'): NextRequest {
  return new Request('https://app.test/api/ai-usage', {
    method: 'PATCH',
    headers: { host: 'app.test', origin },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'owner' });
  mocks.rpc.mockResolvedValue({ data: { id: 'o-1', ai_model_tier: 'capable' }, error: null });
});

describe('PATCH /api/ai-usage', () => {
  it('saves the tier through the guarded RPC and preserves the response contract', async () => {
    const response = await PATCH(request({ ai_model_tier: 'capable' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { ai_model_tier: 'capable' } });
    expect(mocks.rpc).toHaveBeenCalledWith('update_organization_settings', {
      p_patch: { ai_model_tier: 'capable' },
    });
  });
  it('rejects staff and cross-origin requests before writing', async () => {
    expect(
      (await PATCH(request({ ai_model_tier: 'capable' }, 'https://elsewhere.test'))).status,
    ).toBe(403);
    mocks.session.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'staff' });
    expect((await PATCH(request({ ai_model_tier: 'capable' }))).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('does not let the tier endpoint update other organization settings', async () => {
    expect((await PATCH(request({ ai_model_tier: 'capable', plan: 'pro' }))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('returns the database authorization rejection without auditing a change', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: Membership changed' },
    });
    expect((await PATCH(request({ ai_model_tier: 'capable' }))).status).toBe(403);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
