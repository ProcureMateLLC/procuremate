import { describe, expect, it, vi } from 'vitest';
import { loadMobileOnboardingStatus } from '../onboarding-status-load';

interface QueryResult {
  data: { organization_id: string } | null;
  error: { message: string } | null;
}

function usersClient(result: QueryResult) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      return builder;
    };

  builder.select = record('select');
  builder.eq = record('eq');
  builder.is = record('is');
  builder.maybeSingle = vi.fn().mockResolvedValue(result);

  const sb = {
    from: vi.fn((table: string) => {
      expect(table).toBe('users');
      return builder;
    }),
  };

  return { sb, calls, maybeSingle: builder.maybeSingle };
}

const identity = { userId: 'user-1', email: 'alex@example.com' };

describe('loadMobileOnboardingStatus', () => {
  it('returns only the organization id for an active membership', async () => {
    const { sb, calls, maybeSingle } = usersClient({
      data: { organization_id: 'org-1' },
      error: null,
    });

    await expect(loadMobileOnboardingStatus(sb as never, identity)).resolves.toEqual({
      state: 'ready',
      organizationId: 'org-1',
    });
    expect(calls).toEqual([
      { fn: 'select', args: ['organization_id'] },
      { fn: 'eq', args: ['id', 'user-1'] },
      { fn: 'is', args: ['removed_at', null] },
    ]);
    expect(maybeSingle).toHaveBeenCalledOnce();
  });

  it('treats a removed membership hidden by the active-row filter as needing onboarding', async () => {
    const { sb, calls } = usersClient({ data: null, error: null });

    await expect(loadMobileOnboardingStatus(sb as never, identity)).resolves.toEqual({
      state: 'needs_onboarding',
      user: { id: 'user-1', email: 'alex@example.com' },
    });
    expect(calls).toContainEqual({ fn: 'is', args: ['removed_at', null] });
  });

  it('fails generically and deterministically when the singular read errors', async () => {
    const { sb } = usersClient({
      data: null,
      error: { message: 'JSON object requested, multiple rows returned' },
    });

    await expect(loadMobileOnboardingStatus(sb as never, identity)).rejects.toThrow(
      'Could not load onboarding status',
    );
  });
});
