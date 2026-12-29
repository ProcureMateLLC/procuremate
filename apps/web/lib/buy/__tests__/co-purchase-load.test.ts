import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { spendFactFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
const load = vi.hoisted(() => vi.fn());
vi.mock('../buy-again-load', () => ({ loadBuyAgainEvidence: load }));
import { loadCoPurchases, type CoPurchaseCompatibilityReader } from '../co-purchase-load';
import type { CoPurchasePolicy } from '../co-purchase';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const policy: CoPurchasePolicy = {
  version: 'fixture-only-v1',
  window: { start: '2025-01-01', end: '2025-02-01' },
  minimumSeedBaskets: 1,
  minimumPairBaskets: 1,
  minimumLift: { numerator: 0, denominator: 1 },
  limit: 3,
  maxPerDiversityGroup: 1,
};
const reader = { read: vi.fn() } satisfies CoPurchaseCompatibilityReader;
const sb = {} as SupabaseClient<Database>,
  now = new Date('2025-02-02T00:00:00Z');
beforeEach(() => {
  vi.resetAllMocks();
  load.mockResolvedValue({
    version: 'repeat-purchases-v1',
    organizationId: SPEND_ORG,
    facts: [1, 2].map((n) =>
      spendFactFixture({
        id: id(10 + n),
        claimId: id(100),
        productId: id(n),
        inventoryItemId: id(1000 + n),
        businessDate: '2025-01-20',
        effectiveDate: '2025-01-20',
      }),
    ),
    preferences: [],
  });
  reader.read.mockResolvedValue({
    organizationId: SPEND_ORG,
    version: 'explicit-P23-test-double',
    checkedAt: '2025-02-01T00:00:00Z',
    expiresAt: '2025-02-03T00:00:00Z',
    pairs: [
      { seedId: id(1), productId: id(2), diversityKey: 'fixture', evidenceId: 'fixture-only' },
    ],
  });
});
describe('P24 consumer over existing P12 history', () => {
  it('loads only the authenticated organization and consumes an explicit compatibility handoff', async () => {
    const result = await loadCoPurchases(sb, SPEND_ORG, now, { seedIds: [id(1)], policy }, reader);
    expect(load).toHaveBeenCalledExactlyOnceWith(sb, SPEND_ORG, now);
    expect(reader.read).toHaveBeenCalledExactlyOnceWith({
      organizationId: SPEND_ORG,
      seedIds: [id(1)],
      candidateIds: [id(1), id(2)],
      now: now.toISOString(),
    });
    expect(result[0]).toMatchObject({ productId: id(2), counts: { together: 1 } });
  });
  it('fails closed when the actual P23 reader is absent or fails, without fallback inference', async () => {
    reader.read.mockRejectedValue(new Error('P23 unavailable'));
    await expect(
      loadCoPurchases(sb, SPEND_ORG, now, { seedIds: [id(1)], policy }, reader),
    ).rejects.toThrow('P23 unavailable');
  });
  it('retains private hidden preferences and rejects foreign compatibility', async () => {
    load.mockResolvedValue({
      version: 'repeat-purchases-v1',
      organizationId: SPEND_ORG,
      facts: [1, 2].map((n) =>
        spendFactFixture({
          id: id(10 + n),
          claimId: id(100),
          productId: id(n),
          inventoryItemId: id(1000 + n),
          businessDate: '2025-01-20',
          effectiveDate: '2025-01-20',
        }),
      ),
      preferences: [{ productId: id(2), preference: 'hidden' }],
    });
    expect(await loadCoPurchases(sb, SPEND_ORG, now, { seedIds: [id(1)], policy }, reader)).toEqual(
      [],
    );
    reader.read.mockResolvedValue({
      organizationId: id(999),
      version: 'explicit-P23-test-double',
      checkedAt: '2025-02-01T00:00:00Z',
      expiresAt: '2025-02-03T00:00:00Z',
      pairs: [],
    });
    await expect(
      loadCoPurchases(sb, SPEND_ORG, now, { seedIds: [id(1)], policy }, reader),
    ).rejects.toThrow('tenant');
  });
  it('cold start neither queries offers nor fabricates evidence', async () => {
    load.mockResolvedValue({
      version: 'repeat-purchases-v1',
      organizationId: SPEND_ORG,
      facts: [],
      preferences: [],
    });
    expect(await loadCoPurchases(sb, SPEND_ORG, now, { seedIds: [id(1)], policy }, reader)).toEqual(
      [],
    );
    expect(reader.read).not.toHaveBeenCalled();
  });
});
