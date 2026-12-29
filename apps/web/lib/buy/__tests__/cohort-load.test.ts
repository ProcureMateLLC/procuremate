import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadCohortConsent, mutateCohortConsent } from '../cohort-load';
import { COHORT_POLICY } from '../cohort';
const org = '00000000-0000-4000-8000-000000000001';
const single = vi.fn(),
  rpc = vi.fn(),
  eq = vi.fn(() => ({ maybeSingle: single })),
  from = vi.fn(() => ({ select: () => ({ eq }) }));
const sb = { from, rpc } as unknown as SupabaseClient<Database>;
const consent = {
  organizationId: org,
  revision: 0,
  optedIn: false,
  policyVersion: COHORT_POLICY,
  updatedAt: null,
};
beforeEach(() => {
  vi.clearAllMocks();
  single.mockResolvedValue({ data: null, error: null });
});
describe('own consent storage', () => {
  it('defaults off and scopes actual storage to the current organization', async () => {
    expect(await loadCohortConsent(sb, org)).toEqual(consent);
    expect(eq).toHaveBeenCalledWith('organization_id', org);
  });
  it('does not disguise a database failure as consent off', async () => {
    single.mockResolvedValue({ data: null, error: Error('offline') });
    await expect(loadCohortConsent(sb, org)).rejects.toThrow('offline');
  });
  it('sends only a validated consent command and rejects foreign receipts', async () => {
    rpc.mockResolvedValueOnce({ data: consent, error: null }).mockResolvedValueOnce({
      data: { ...consent, organizationId: '00000000-0000-4000-8000-000000000002' },
      error: null,
    });
    expect((await mutateCohortConsent(sb, org, { action: 'withdraw' })).consent).toEqual(consent);
    expect(rpc).toHaveBeenCalledWith('mutate_procurement_cohort_consent_v1', {
      p_command: { action: 'withdraw' },
    });
    await expect(mutateCohortConsent(sb, org, { action: 'withdraw' })).rejects.toThrow(
      'tenant mismatch',
    );
    await expect(
      mutateCohortConsent(sb, org, { action: 'withdraw', organizationId: org }),
    ).rejects.toThrow();
  });
});
