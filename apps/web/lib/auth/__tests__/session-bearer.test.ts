import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * WP-C — requireSession resolves identity from whichever transport is present:
 * the cookie session (getUser with no token, unchanged) or a bearer JWT
 * (getUser with the token). Org/role lookup + RLS reliance are untouched.
 */

const bearerTokenMock = vi.fn<() => Promise<string | null>>();
const getUserMock = vi.fn();
const createClientMock = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  bearerToken: () => bearerTokenMock(),
  createClient: () => createClientMock(),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: () => ({}) }),
}));
vi.mock('next/navigation', () => ({
  redirect: (p: string) => {
    throw new Error('REDIRECT:' + p);
  },
}));
vi.mock('@/lib/observability/tenant-context', () => ({ setTenantScope: () => undefined }));

interface UsersChain {
  select: () => UsersChain;
  eq: () => UsersChain;
  is: () => UsersChain;
  maybeSingle: () => Promise<{ data: unknown }>;
}
function usersChain(data: unknown): UsersChain {
  const chain: UsersChain = {
    select: () => chain,
    eq: () => chain,
    is: () => chain,
    maybeSingle: () => Promise.resolve({ data }),
  };
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules(); // clear React cache() memoization between cases
  getUserMock.mockResolvedValue({ data: { user: { id: 'u1', email: 'a@b.c' } } });
  createClientMock.mockResolvedValue({
    auth: { getUser: getUserMock },
    from: () =>
      usersChain({
        organization_id: 'org-1',
        role: 'owner',
        organizations: { name: 'Acme', vertical: 'other', deleted_at: null },
      }),
  });
});

describe('requireSession transport threading', () => {
  it('cookie path: resolves with getUser(undefined) (web unchanged)', async () => {
    bearerTokenMock.mockResolvedValue(null);
    const { requireSession } = await import('../session');
    const ctx = await requireSession();
    expect(getUserMock).toHaveBeenCalledWith(undefined);
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(ctx.organizationId).toBe('org-1');
    expect(ctx.role).toBe('owner');
  });

  it('bearer path: resolves the same context with getUser(token)', async () => {
    bearerTokenMock.mockResolvedValue('jwt-tok');
    const { requireSession } = await import('../session');
    const ctx = await requireSession();
    expect(getUserMock).toHaveBeenCalledWith('jwt-tok');
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(ctx.userId).toBe('u1');
    expect(ctx.organizationId).toBe('org-1');
  });
});
