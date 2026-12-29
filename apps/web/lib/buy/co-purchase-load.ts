import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadBuyAgainEvidence } from './buy-again-load';
import {
  buildCoPurchaseSuggestions,
  buildProcurementBaskets,
  coPurchasePolicySchema,
  type CoPurchaseCompatibility,
  type CoPurchasePolicy,
} from './co-purchase';

export interface CoPurchaseCompatibilityReader {
  /** Required P23 handoff; no title similarity, invented substitute, default
   * implementation or offer lookup is provided here. C10 shape is not frozen. */
  read(input: {
    organizationId: string;
    seedIds: readonly string[];
    candidateIds: readonly string[];
    now: string;
  }): Promise<CoPurchaseCompatibility>;
}

/** Existing tenant/purpose-scoped P12 reader and C04 facts are the sole source. */
export async function loadCoPurchases(
  sb: SupabaseClient<Database>,
  organizationId: string,
  now: Date,
  input: {
    seedIds: readonly string[];
    policy: CoPurchasePolicy;
    alreadyPresentedProductIds?: readonly string[];
  },
  compatibility: CoPurchaseCompatibilityReader,
) {
  const policy = coPurchasePolicySchema.parse(input.policy);
  const evidence = await loadBuyAgainEvidence(sb, organizationId, now);
  const baskets = buildProcurementBaskets(
    organizationId,
    evidence.facts,
    now.toISOString().slice(0, 10),
  );
  const candidates = [
    ...new Set(
      baskets
        .filter((b) => b.businessDate >= policy.window.start && b.businessDate < policy.window.end)
        .flatMap((b) => b.productIds),
    ),
  ];
  if (!candidates.length || !input.seedIds.length) return [];
  const snapshot = await compatibility.read({
    organizationId,
    seedIds: input.seedIds,
    candidateIds: candidates,
    now: now.toISOString(),
  });
  return buildCoPurchaseSuggestions({
    organizationId,
    baskets,
    seedIds: input.seedIds,
    policy,
    compatibility: snapshot,
    now: now.toISOString(),
    hiddenProductIds: evidence.preferences
      .filter((p) => p.preference === 'hidden')
      .map((p) => p.productId),
    alreadyPresentedProductIds: input.alreadyPresentedProductIds,
  });
}
