import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Without the Apple creds (the unit-test + default case) APNs dispatch is a no-op:
 * no DB lookup, no network. That's what keeps it safe to ship before iOS push is
 * provisioned. The configured send path needs a real .p8 + device to verify.
 */
const createServiceRoleClientMock = vi.fn();
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => createServiceRoleClientMock(),
}));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn() } }));

import { apnsConfigured, notifyOrgNeedsReview } from '../dispatch';

beforeEach(() => vi.clearAllMocks());

describe('APNs dispatch (unconfigured)', () => {
  it('apnsConfigured() is false without the APNS_* env', () => {
    expect(apnsConfigured()).toBe(false);
  });

  it('notifyOrgNeedsReview no-ops without creds (no DB lookup, no send)', async () => {
    await expect(notifyOrgNeedsReview('org-1', 3)).resolves.toBeUndefined();
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });
});
