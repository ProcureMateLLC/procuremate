import type { Database } from '@procuremate/shared-types/database.types';
import type { MobileActions, UserRole } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadOrderExecutions } from '@/lib/buy/order-execution-load';
import { getGrantedCapabilities } from '@/lib/chat/capabilities';
import { buildMobileActions } from './actions';
import { loadBuyInputs } from './buy-inputs-load';

export async function loadMobileActions(
  sb: SupabaseClient<Database>,
  organizationId: string,
  userId: string,
  role: UserRole,
): Promise<MobileActions> {
  const [{ buyBoard, reorder, pastOrders }, grantedCapabilities] = await Promise.all([
    loadBuyInputs(sb, organizationId),
    getGrantedCapabilities(sb, userId),
  ]);
  const orderExecutions =
    pastOrders.items.length === 0
      ? new Map()
      : await loadOrderExecutions(
          sb,
          organizationId,
          pastOrders.items.map((order) => order.id),
        );
  return buildMobileActions({
    buyBoard,
    reorder,
    orders: pastOrders.items,
    providerOrderedRecommendationIds: new Set(orderExecutions.keys()),
    authorization: {
      canDecideRecommendations:
        role !== 'staff' && grantedCapabilities.includes('recommendation.act'),
      canManageOrderLifecycle:
        role !== 'staff' && grantedCapabilities.includes('recommendation.lifecycle'),
    },
  });
}
