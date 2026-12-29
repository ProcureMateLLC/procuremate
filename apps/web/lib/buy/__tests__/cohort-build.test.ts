import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  rebuildCohort,
  loadApprovedCohort,
  invalidateCohortSource,
  type CohortSource,
  type CohortServingApproval,
} from '../cohort-build';
import { COHORT_POLICY, type CohortBatch } from '../cohort';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rpc = vi.fn(),
  sb = { rpc } as unknown as SupabaseClient<Database>;
const now = () => new Date('2026-10-26T10:00:00Z');
const batch: CohortBatch = {
  quarter: '2026-Q3',
  sourceRevision: id(9),
  checkedAt: now().toISOString(),
  organizations: [],
};
const scope = { organizationId: id(1), vertical: 'other' as const };
const acceptance = {
  ...scope,
  releaseId: id(2),
  policyVersion: COHORT_POLICY as typeof COHORT_POLICY,
  privacyReviewId: id(3),
  realDataReceiptId: id(4),
  evidence: 'real_eligible' as const,
  checkedAt: now().toISOString(),
  expiresAt: '2026-10-26T10:05:00Z',
};
const current = vi.fn();
const gate = { current } satisfies CohortServingApproval;
beforeEach(() => {
  vi.resetAllMocks();
  current.mockResolvedValue(null);
});
describe('P25 required source and reviewed serving consumers (explicit doubles only)', () => {
  it('commits only inside P14 authorization and uses database epoch CAS', async () => {
    let within = false;
    const source: CohortSource = {
      async withAuthorizedQuarter(q, consume) {
        expect(q).toBe(batch.quarter);
        within = true;
        try {
          return await consume(batch);
        } finally {
          within = false;
        }
      },
    };
    rpc.mockImplementation((name: string) => {
      expect(within).toBe(true);
      return Promise.resolve({
        data: name === 'procurement_cohort_epoch_v1' ? '8' : { releaseIds: [], epoch: '8' },
        error: null,
      });
    });
    expect(await rebuildCohort(sb, source, batch.quarter, now)).toEqual({
      releaseIds: [],
      epoch: '8',
    });
    expect(rpc.mock.calls[1]).toEqual([
      'publish_procurement_cohort_v1',
      {
        p_expected_epoch: '8',
        p_release: {
          policyVersion: COHORT_POLICY,
          quarter: batch.quarter,
          sourceRevision: id(9),
          segments: [],
        },
      },
    ]);
  });
  it('propagates source denial and consent races without acknowledging a partial build', async () => {
    const denied: CohortSource = {
      withAuthorizedQuarter() {
        return Promise.reject(Error('source denied'));
      },
    };
    await expect(rebuildCohort(sb, denied, batch.quarter, now)).rejects.toThrow('source denied');
    expect(rpc).not.toHaveBeenCalled();
    const source: CohortSource = { withAuthorizedQuarter: (_q, consume) => consume(batch) };
    rpc
      .mockResolvedValueOnce({ data: '2', error: null })
      .mockResolvedValueOnce({ data: null, error: { code: '40001' } });
    await expect(rebuildCohort(sb, source, batch.quarter, now)).rejects.toEqual({ code: '40001' });
  });
  it('never reads private aggregates without separate privacy and real-data acceptance', async () => {
    expect(await loadApprovedCohort(sb, scope, gate, now)).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
    current.mockResolvedValue({ ...acceptance, evidence: 'synthetic' });
    await expect(loadApprovedCohort(sb, scope, gate, now)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each(['wrong_org', 'expired', 'future', 'stale'] as const)(
    'fails closed for %s acceptance',
    async (kind) => {
      current.mockResolvedValue({
        ...acceptance,
        ...(kind === 'wrong_org'
          ? { organizationId: id(99) }
          : kind === 'expired'
            ? { expiresAt: now().toISOString() }
            : kind === 'future'
              ? { checkedAt: '2026-10-27T00:00:00Z' }
              : { checkedAt: '2026-10-25T00:00:00Z' }),
      });
      expect(await loadApprovedCohort(sb, scope, gate, now)).toBeNull();
      expect(rpc).not.toHaveBeenCalled();
    },
  );
  it('checks fresh private persistence on every read and omits invalidated cache', async () => {
    current.mockResolvedValue(acceptance);
    const release = {
      releaseId: id(2),
      policyVersion: COHORT_POLICY,
      quarter: '2026-Q3',
      vertical: 'other',
      expiresAt: '2026-10-26T10:04:00Z',
      items: [{ productIds: [id(5)], reason: 'eligible_industry_procurement' }],
    };
    rpc
      .mockResolvedValueOnce({ data: release, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    expect(await loadApprovedCohort(sb, scope, gate, now)).toEqual(release);
    expect(await loadApprovedCohort(sb, scope, gate, now)).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
  });
  it('rejects private fields and wrong-scope release results', async () => {
    current.mockResolvedValue(acceptance);
    rpc.mockResolvedValue({
      data: {
        releaseId: id(2),
        policyVersion: COHORT_POLICY,
        quarter: '2026-Q3',
        vertical: 'other',
        expiresAt: '2026-10-26T10:04:00Z',
        items: [],
        buyers: ['private'],
      },
      error: null,
    });
    await expect(loadApprovedCohort(sb, scope, gate, now)).rejects.toThrow();
  });
  it('propagates source invalidation failure so P14 cannot acknowledge it', async () => {
    rpc
      .mockResolvedValueOnce({ data: '9', error: null })
      .mockResolvedValueOnce({ data: null, error: Error('offline') });
    expect(await invalidateCohortSource(sb, id(1))).toBe('9');
    await expect(invalidateCohortSource(sb, id(1))).rejects.toThrow('offline');
  });
});
