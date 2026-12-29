import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Vertical } from '@procuremate/shared-types';
import { loadCoPurchases, type CoPurchaseCompatibilityReader } from './co-purchase-load';
import type { CoPurchasePolicy } from './co-purchase';
import type { loadApprovedCohort } from './cohort-build';
import {
  buildSegmentedFeed,
  discoveryContextSchema,
  type DiscoveryContext,
  type DiscoverySectionId,
} from './segmented-feed';

/** Required P23/P25 handoff. No production relationship, compatibility, source
 * authorization, approval or provider implementation is provided by P26. Reads
 * must use already-verified data; pagination never calls these readers. */
export interface SegmentedFeedSources {
  context(scope: { organizationId: string; vertical: Vertical }): Promise<DiscoveryContext>;
  compatibility: CoPurchaseCompatibilityReader;
  industry(scope: {
    organizationId: string;
    vertical: Vertical;
  }): Promise<Awaited<ReturnType<typeof loadApprovedCohort>>>;
}
export async function loadSegmentedFeed(
  sb: SupabaseClient<Database>,
  scope: { organizationId: string; vertical: Vertical },
  now: Date,
  sources: SegmentedFeedSources,
  input: {
    seedIds: readonly string[];
    policy: CoPurchasePolicy;
    alreadyPresentedProductIds: readonly string[];
    hiddenProductIds: readonly string[];
  },
) {
  const context = discoveryContextSchema.parse(await sources.context(scope));
  if (context.organizationId !== scope.organizationId) throw Error('Discovery tenant mismatch');
  const outcomes = await Promise.allSettled([
    loadCoPurchases(
      sb,
      scope.organizationId,
      now,
      {
        seedIds: input.seedIds,
        policy: input.policy,
        alreadyPresentedProductIds: input.alreadyPresentedProductIds,
      },
      sources.compatibility,
    ),
    sources.industry(scope),
  ]);
  const [team, industry] = outcomes,
    unavailable: DiscoverySectionId[] = [];
  if (team.status === 'rejected') unavailable.push('team');
  if (industry.status === 'rejected') unavailable.push('industry');
  return buildSegmentedFeed({
    ...input,
    context,
    ...scope,
    now: now.toISOString(),
    team: team.status === 'fulfilled' ? team.value : [],
    teamWindow: input.policy.window,
    industry: industry.status === 'fulfilled' ? industry.value : null,
    unavailable,
  });
}
