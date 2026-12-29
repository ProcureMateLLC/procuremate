import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import type * as RestockAvailability from '../restock-availability';

vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: vi.fn() }));

beforeEach(() => {
  vi.mocked(loadBillingPlan)
    .mockReset()
    .mockResolvedValue({ plan: 'pro' } as Awaited<ReturnType<typeof loadBillingPlan>>);
});

const { getSessionMock, requireSessionMock, getEnvMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  requireSessionMock: vi.fn(),
  getEnvMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: getSessionMock,
  requireSession: requireSessionMock,
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));

// Exercise the explicit false override independently of the default-on build.
vi.mock('../restock-availability', async (importOriginal) => {
  const actual = await importOriginal<typeof RestockAvailability>();
  return {
    ...actual,
    isRestockPreviewer: (email: string | undefined, allowlist: string | undefined) =>
      actual.isRestockPreviewer(email, allowlist, false),
  };
});
import { RESTOCK_UNAVAILABLE_CODE } from '../restock-availability';
import { requireRestockAccess, restockAccessForSession } from '../restock-preview-access';

function session(email: string) {
  return { userId: 'u1', email, organizationId: 'o1', role: 'owner' as const };
}

describe('requireRestockAccess', () => {
  it.each(['starter', 'pro'])(
    'includes Marketplace for %s without a billing lookup',
    async (plan) => {
      getSessionMock.mockResolvedValue(session('riley@example.com'));
      vi.mocked(loadBillingPlan).mockResolvedValueOnce({ plan } as Awaited<
        ReturnType<typeof loadBillingPlan>
      >);
      expect(await requireRestockAccess()).toBeNull();
      expect(loadBillingPlan).not.toHaveBeenCalled();
    },
  );

  it('does not make Marketplace depend on a plan lookup outage', async () => {
    getSessionMock.mockResolvedValue(session('riley@example.com'));
    vi.mocked(loadBillingPlan).mockRejectedValueOnce(new Error('database unavailable'));
    expect(await requireRestockAccess()).toBeNull();
    expect(loadBillingPlan).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    getSessionMock.mockReset();
    getEnvMock.mockReset();
    getEnvMock.mockReturnValue({ RESTOCK_PREVIEW_EMAILS: 'riley@example.com,jordan@example.com' });
  });

  it('lets an allowlisted session through', async () => {
    getSessionMock.mockResolvedValue(session('jordan@example.com'));
    expect(await requireRestockAccess()).toBeNull();
  });

  it('refuses a session outside the allowlist with a 403 the client can branch on', async () => {
    getSessionMock.mockResolvedValue(session('customer@example.com'));

    const res = await requireRestockAccess();

    expect(res).not.toBeNull();
    expect(res?.status).toBe(403);
    const body: unknown = await res?.json();
    expect(body).toEqual({
      ok: false,
      error: { message: 'Restock is coming soon.', code: RESTOCK_UNAVAILABLE_CODE },
    });
  });

  // Role is not the gate — an owner of a customer org is exactly who this
  // withholds the board from.
  it('refuses an org owner who is not on the list', async () => {
    getSessionMock.mockResolvedValue(session('owner@customer.org'));
    expect((await requireRestockAccess())?.status).toBe(403);
  });

  // With the switch explicitly off, an unset allowlist admits nobody.
  it('refuses everyone when the allowlist is unset', async () => {
    getEnvMock.mockReturnValue({ RESTOCK_PREVIEW_EMAILS: undefined });
    getSessionMock.mockResolvedValue(session('riley@example.com'));
    expect((await requireRestockAccess())?.status).toBe(403);
  });

  // The route's own auth check owns the 401 — this guard only answers "is
  // Restock open to this person", and returning a 403 here would mask it.
  it('defers to the route when there is no session', async () => {
    getSessionMock.mockResolvedValue(null);
    expect(await requireRestockAccess()).toBeNull();
  });

  // A long Argus turn asks many model steps after it authenticated. A fresh
  // lookup that misses an expiring token would read as "no session" and admit
  // the caller, so the gate judges the session it is handed instead.
  it('judges a session the caller already holds without looking one up', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await requireRestockAccess(
      session('customer@example.com') as Parameters<typeof requireRestockAccess>[0],
    );
    expect(res?.status).toBe(403);
    expect(getSessionMock).not.toHaveBeenCalled();
  });
});

describe('restockAccessForSession', () => {
  it.each(['starter', 'pro'])('opens Marketplace to %s without a billing lookup', async (plan) => {
    requireSessionMock.mockResolvedValue(session('riley@example.com'));
    vi.mocked(loadBillingPlan).mockResolvedValueOnce({ plan } as Awaited<
      ReturnType<typeof loadBillingPlan>
    >);
    expect(await restockAccessForSession()).toBe(true);
    expect(loadBillingPlan).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    requireSessionMock.mockReset();
    getEnvMock.mockReset();
    getEnvMock.mockReturnValue({ RESTOCK_PREVIEW_EMAILS: 'riley@example.com, jordan@example.com' });
  });

  it('opens the board to an allowlisted session', async () => {
    requireSessionMock.mockResolvedValue(session('riley@example.com'));
    expect(await restockAccessForSession()).toBe(true);
  });

  // Signing in with the same address in different case is the same tester; the
  // entries either side of the comma are trimmed too.
  it('matches the address case-folded and trimmed', async () => {
    requireSessionMock.mockResolvedValue(session('Jordan@Example.com'));
    expect(await restockAccessForSession()).toBe(true);
  });

  // A near-miss address is a stranger, not a tester — no suffix or substring
  // rule, or anyone registering `notriley@…` would get the board.
  it('withholds the board from an address that merely looks like a listed one', async () => {
    requireSessionMock.mockResolvedValue(session('notriley@example.com'));
    expect(await restockAccessForSession()).toBe(false);
  });

  // An explicitly disabled rollout still requires an allowlisted tester.
  it('withholds the board from everyone when the allowlist is unset', async () => {
    getEnvMock.mockReturnValue({ RESTOCK_PREVIEW_EMAILS: undefined });
    requireSessionMock.mockResolvedValue(session('riley@example.com'));
    expect(await restockAccessForSession()).toBe(false);
  });

  // Unlike the route guard, this one has no "the caller owns the 401" escape:
  // requireSession's redirect must propagate, never be answered as `false`,
  // which would render a signed-out visitor a coming-soon page instead.
  it('propagates a missing session rather than answering false', async () => {
    requireSessionMock.mockRejectedValue(new Error('NEXT_REDIRECT'));
    await expect(restockAccessForSession()).rejects.toThrow('NEXT_REDIRECT');
  });
});
