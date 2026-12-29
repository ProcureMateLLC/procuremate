import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  enforcement: 'false' as 'true' | 'false',
  session: null as { organizationId: string } | null,
  orgRow: {
    data: null as Record<string, unknown> | null,
    error: null as { message: string } | null,
  },
  loggerError: vi.fn(),
}));

vi.mock('@/lib/env', () => ({
  getEnv: () => ({ BILLING_ENFORCEMENT_ENABLED: h.enforcement }),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => h.session }));
vi.mock('@/lib/logger', () => ({
  logger: { error: h.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => h.orgRow }) }),
    }),
  }),
}));

import { requireUnlockedWorkspace } from '@/lib/billing/guard';

beforeEach(() => {
  vi.clearAllMocks();
  h.enforcement = 'true';
  h.session = { organizationId: 'org_1' };
  h.orgRow = { data: null, error: null };
});

describe('requireUnlockedWorkspace', () => {
  it('no-ops (null) when enforcement is disabled, even for a locked org', async () => {
    h.enforcement = 'false';
    h.orgRow = { data: { billing_status: 'canceled', trial_ends_at: '' }, error: null };
    expect(await requireUnlockedWorkspace()).toBeNull();
  });

  it('no-ops (null) when there is no session (route handles the 401)', async () => {
    h.session = null;
    expect(await requireUnlockedWorkspace()).toBeNull();
  });

  it('returns a 402 when the workspace is locked and enforcement is on', async () => {
    h.orgRow = {
      data: { billing_status: 'canceled', trial_ends_at: new Date().toISOString() },
      error: null,
    };
    const res = await requireUnlockedWorkspace();
    expect(res).not.toBeNull();
    expect(res?.status).toBe(402);
  });

  it('proceeds (null) when the workspace is unlocked (active)', async () => {
    h.orgRow = {
      data: { billing_status: 'active', trial_ends_at: new Date().toISOString() },
      error: null,
    };
    expect(await requireUnlockedWorkspace()).toBeNull();
  });

  it('honors the card grace: trialing-past-expiry WITH a card proceeds', async () => {
    h.orgRow = {
      data: {
        billing_status: 'trialing',
        trial_ends_at: new Date(Date.now() - 1).toISOString(),
        has_payment_method: true,
      },
      error: null,
    };
    expect(await requireUnlockedWorkspace()).toBeNull();
  });

  it('fails OPEN (null) on a DB read error, and logs it', async () => {
    h.orgRow = { data: null, error: { message: 'db down' } };
    expect(await requireUnlockedWorkspace()).toBeNull();
    expect(h.loggerError).toHaveBeenCalled();
  });
});
