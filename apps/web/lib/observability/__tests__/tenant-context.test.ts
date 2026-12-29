import { describe, expect, it, vi, beforeEach } from 'vitest';

const setUser = vi.fn();
const setTag = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  setUser: (...a: unknown[]) => setUser(...a),
  setTag: (...a: unknown[]) => setTag(...a),
}));

import { setTenantScope } from '@/lib/observability/tenant-context';

describe('setTenantScope', () => {
  beforeEach(() => {
    setUser.mockClear();
    setTag.mockClear();
  });

  it('sets user id and tenant tags', () => {
    setTenantScope({ userId: 'u1', organizationId: 'org9', vertical: 'pharmacy' });
    expect(setUser).toHaveBeenCalledWith({ id: 'u1' });
    expect(setTag).toHaveBeenCalledWith('organization_id', 'org9');
    expect(setTag).toHaveBeenCalledWith('vertical', 'pharmacy');
  });

  it('never throws if Sentry calls throw', () => {
    setTag.mockImplementationOnce(() => {
      throw new Error('sentry down');
    });
    expect(() =>
      setTenantScope({ userId: 'u1', organizationId: 'o', vertical: 'other' }),
    ).not.toThrow();
  });
});
