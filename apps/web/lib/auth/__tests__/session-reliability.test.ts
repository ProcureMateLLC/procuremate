import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';

const { getUser, userLookup, adminLookup } = vi.hoisted(() => ({
  getUser: vi.fn(),
  userLookup: vi.fn(),
  adminLookup: vi.fn(),
}));

function query(lookup: typeof userLookup) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    is: () => chain,
    maybeSingle: lookup,
  };
  return chain;
}

vi.mock('@/lib/supabase/server', () => ({
  bearerToken: () => Promise.resolve(null),
  createClient: () => Promise.resolve({ auth: { getUser }, from: () => query(userLookup) }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: () => query(adminLookup) }),
}));
vi.mock('@/lib/observability/tenant-context', () => ({ setTenantScope: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), {
      digest: `NEXT_REDIRECT;replace;${path};307;`,
    });
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  getUser.mockResolvedValue({
    data: { user: { id: 'u1', email: 'one@example.test' } },
    error: null,
  });
  userLookup.mockResolvedValue({ data: null, error: null });
  adminLookup.mockResolvedValue({ data: null, error: null });
});

describe('session failure classification', () => {
  it.each(['requireSession', 'getSession', 'getAuthUser'] as const)(
    '%s preserves temporary auth failure instead of reporting a signed-out user',
    async (method) => {
      getUser.mockResolvedValue({
        data: { user: null },
        error: new AuthRetryableFetchError('Service unavailable', 503),
      });
      const session = await import('../session');

      await expect(session[method]()).rejects.toMatchObject({ name: 'SessionUnavailableError' });
      expect(userLookup).not.toHaveBeenCalled();
      expect(adminLookup).not.toHaveBeenCalled();
    },
  );

  it('does not turn failed users lookups into new-user onboarding', async () => {
    userLookup.mockResolvedValue({
      data: null,
      error: { code: 'PGRST000', message: 'Database unavailable' },
    });
    adminLookup.mockResolvedValue({
      data: null,
      error: { code: 'PGRST000', message: 'Database unavailable' },
    });
    const { requireSession } = await import('../session');

    await expect(requireSession()).rejects.toMatchObject({ name: 'SessionUnavailableError' });
    expect(adminLookup).toHaveBeenCalledTimes(1);
  });

  it('preserves the verified-user fallback for a fresh tenant with an RLS recursion error', async () => {
    userLookup.mockResolvedValue({
      data: null,
      error: { code: '42P17', message: 'infinite recursion detected in policy for relation users' },
    });
    adminLookup.mockResolvedValue({
      data: {
        organization_id: 'org-one',
        role: 'owner',
        organizations: { name: 'One', vertical: 'other', deleted_at: null },
      },
      error: null,
    });
    const { getSession } = await import('../session');
    await expect(getSession()).resolves.toMatchObject({ userId: 'u1', organizationId: 'org-one' });
  });

  it('does not turn a failed fallback lookup into new-user onboarding', async () => {
    adminLookup.mockResolvedValue({
      data: null,
      error: { code: 'PGRST000', message: 'Database unavailable' },
    });
    const { getSession } = await import('../session');

    await expect(getSession()).rejects.toMatchObject({ name: 'SessionUnavailableError' });
  });

  it('still sends a genuinely missing account row to onboarding', async () => {
    const { requireSession } = await import('../session');
    await expect(requireSession()).rejects.toMatchObject({
      digest: 'NEXT_REDIRECT;replace;/onboarding;307;',
    });
  });

  it('still reports a revoked session as signed out', async () => {
    getUser.mockResolvedValue({
      data: { user: null },
      error: new AuthApiError('Invalid refresh token', 400, 'refresh_token_not_found'),
    });
    const { getSession } = await import('../session');
    await expect(getSession()).resolves.toBeNull();
  });
});
