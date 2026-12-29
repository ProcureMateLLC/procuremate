import type { MobileShopping } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadBuyAgain } from '@/lib/buy/buy-again-load';
import { loadDealsBoard } from '@/lib/buy/deals-load';
import { buildUnifiedFeed } from '@/lib/buy/unified-board';
import { loadBuyInputs } from './buy-inputs-load';
import { buildMobileShopping } from './shopping';

/**
 * The phone's "Buy again" and "Deals" (PM-541), from the feed and past orders
 * the web Buy page builds them from, through the same Deals loader.
 */
export async function loadMobileShopping(
  sb: SupabaseClient<Database>,
  organizationId: string,
  now: Date,
): Promise<MobileShopping> {
  const { buyBoard, reorder } = await loadBuyInputs(sb, organizationId);
  const feed = buildUnifiedFeed({ cards: buyBoard.cards, recsById: buyBoard.recsById, reorder });
  const deals = await loadDealsBoard(sb, organizationId, feed.cards, now.toISOString());
  return buildMobileShopping({ buyAgain: await loadBuyAgain(sb, organizationId, now), deals });
}
