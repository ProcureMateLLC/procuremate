import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { CoPurchasePolicy } from '../co-purchase';
const load = vi.hoisted(() => vi.fn());
vi.mock('../co-purchase-load', () => ({ loadCoPurchases: load }));
import { loadSegmentedFeed, type SegmentedFeedSources } from '../segmented-feed-load';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { organizationId: id(1), vertical: 'other' as const },
  now = new Date('2026-10-26T10:00:00Z');
const policy: CoPurchasePolicy = {
  version: 'fixture-only',
  window: { start: '2026-07-01', end: '2026-10-01' },
  minimumSeedBaskets: 5,
  minimumPairBaskets: 3,
  minimumLift: { numerator: 1, denominator: 1 },
  limit: 6,
  maxPerDiversityGroup: 2,
};
const context = vi.fn(),
  industry = vi.fn(),
  compatibility = { read: vi.fn() },
  sources = { context, industry, compatibility } satisfies SegmentedFeedSources;
const sb = {} as SupabaseClient<Database>,
  input = { seedIds: [id(3)], policy, alreadyPresentedProductIds: [], hiddenProductIds: [] };
beforeEach(() => {
  vi.resetAllMocks();
  load.mockResolvedValue([]);
  industry.mockResolvedValue(null);
  context.mockResolvedValue({
    organizationId: scope.organizationId,
    snapshotId: id(2),
    sourceVersion: 'P23-fixture',
    expiresAt: '2026-10-26T10:05:00Z',
    products: [],
    related: [],
    curatedIndustry: [],
  });
});
describe('required source consumer, no default producer or synthetic fallback', () => {
  it('calls current P24 engine and explicit P23/P25 ports with the tenant scope', async () => {
    // The source DTO carries org scope; vertical is supplied by the authenticated caller.
    const result = await loadSegmentedFeed(sb, scope, now, sources, input);
    expect(result.sections).toEqual([]);
    expect(result.unavailable).toEqual([]);
    expect(load).toHaveBeenCalledWith(
      sb,
      scope.organizationId,
      now,
      { seedIds: input.seedIds, policy, alreadyPresentedProductIds: [] },
      compatibility,
    );
    expect(industry).toHaveBeenCalledWith(scope);
  });
  it('labels independently unavailable sections without falling back to fabricated popularity', async () => {
    load.mockRejectedValue(Error('P24 unavailable'));
    industry.mockRejectedValue(Error('P25 unavailable'));
    const result = await loadSegmentedFeed(sb, scope, now, sources, input);
    expect(result.unavailable).toEqual(['team', 'industry']);
    expect(result.sections).toEqual([]);
  });
  it('refuses missing/foreign P23 context before other data reads', async () => {
    context.mockRejectedValue(Error('P23 unavailable'));
    await expect(loadSegmentedFeed(sb, scope, now, sources, input)).rejects.toThrow(
      'P23 unavailable',
    );
    expect(load).not.toHaveBeenCalled();
    context.mockResolvedValue({
      organizationId: id(99),
      snapshotId: id(2),
      sourceVersion: 'fixture',
      expiresAt: '2026-10-26T10:05:00Z',
      products: [],
      related: [],
      curatedIndustry: [],
    });
    await expect(loadSegmentedFeed(sb, scope, now, sources, input)).rejects.toThrow('tenant');
    expect(industry).not.toHaveBeenCalled();
  });
});
