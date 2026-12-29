import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { spendFactSchema, spendRequestSchema } from '@/lib/reports/spend-metrics';
import { nextSpendDay } from '@/lib/reports/spend-scope';
import { loadProductRoomRecords } from './reorder-board-load';
import { buildReorderBoard } from './reorder-board';
import { loadReorderByPlans } from '@/lib/buy-agent/reorder-by-load';
import { loadOpenOrders } from '@/lib/ordering/orders-load';
import { loadShopExtras } from './shop-extras-load';
import { buildBuyAgain, repeatPreferenceSchema, REPEAT_PROFILE_VERSION } from './buy-again';

const evidenceSchema = z.strictObject({
  version: z.literal(REPEAT_PROFILE_VERSION),
  organizationId: z.uuid(),
  facts: z.array(spendFactSchema),
  preferences: z.array(repeatPreferenceSchema),
});
export async function loadBuyAgainEvidence(
  sb: SupabaseClient<Database>,
  organizationId: string,
  now: Date,
  scope: { buyerId?: string; roomIds?: string[]; buildingIds?: string[] } = {},
) {
  const request = spendRequestSchema.parse({
    start: '0001-01-01',
    end: nextSpendDay(now.toISOString().slice(0, 10)),
    timezone: 'UTC',
    dateBasis: 'purchase_business_date',
    amountBasis: 'gross',
    filters: {
      buyerScope: scope.buyerId ? 'buyer' : 'all',
      buyerId: scope.buyerId ?? null,
      roomIds: scope.roomIds ?? null,
      buildingIds: scope.buildingIds ?? null,
    },
  });
  const { data, error } = await sb.rpc('load_repeat_purchases_v1', {
    p_org: organizationId,
    p_request: request,
  });
  if (error) throw new Error('Repeat purchase history unavailable');
  const result = evidenceSchema.parse(data);
  if (result.organizationId !== organizationId) throw new Error('Repeat purchase scope mismatch');
  return result;
}

/** Both web views use one purpose-checked snapshot and the same profile builder.
 * Only summary lines cross the client boundary, never the underlying buyer facts. */
export async function loadBuyAgainScopes(
  sb: SupabaseClient<Database>,
  organizationId: string,
  now: Date,
  context: Pick<Parameters<typeof buildBuyAgain>[0], 'board' | 'plans'> & { buyerId: string },
) {
  const evidence = await loadBuyAgainEvidence(sb, organizationId, now);
  const input = { ...evidence, now, board: context.board, plans: context.plans };
  return {
    team: buildBuyAgain(input),
    buyer: buildBuyAgain({ ...input, buyerId: context.buyerId }),
  };
}

/** Shared profile reader. Web reuses already-loaded C08 inputs; the phone loads them in bulk. */
export async function loadBuyAgain(
  sb: SupabaseClient<Database>,
  organizationId: string,
  now: Date,
  context?: Pick<Parameters<typeof buildBuyAgain>[0], 'board' | 'plans' | 'buyerId'>,
) {
  const evidence = await loadBuyAgainEvidence(sb, organizationId, now, {
    buyerId: context?.buyerId,
  });
  let board = context?.board,
    plans = context?.plans;
  if (!context) {
    const [records, offers, openOrders] = await Promise.all([
      loadProductRoomRecords(sb, organizationId),
      loadShopExtras(sb, organizationId),
      loadOpenOrders(sb, organizationId, { includeArrivals: true }),
    ]);
    board = buildReorderBoard(records);
    plans = await loadReorderByPlans(sb, organizationId, {
      records,
      board,
      offers,
      openOrders,
      categories: new Map(),
      now,
    }).catch(() => null);
  }
  return buildBuyAgain({ ...evidence, now, buyerId: context?.buyerId, board, plans });
}
