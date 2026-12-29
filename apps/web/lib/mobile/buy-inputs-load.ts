import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadBuyBoard, type BuyBoardResult } from '@/lib/buy/board-load';
import type { ReorderBoard } from '@/lib/buy/reorder-board';
import { loadReorderBoard } from '@/lib/buy/reorder-board-load';
import {
  getOptimizationMode,
  listPastOrders,
  type PastOrderRow,
} from '@/lib/recommendations/reads';

export interface BuyInputs {
  buyBoard: BuyBoardResult;
  reorder: ReorderBoard;
  pastOrders: { items: PastOrderRow[]; count: number };
}

/**
 * The three reads every handheld Buy surface starts from — the Buy board in the
 * workspace's optimization mode, the reorder engine's board, and past orders —
 * so the actions read and the shopping read cannot load them two ways.
 */
export async function loadBuyInputs(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<BuyInputs> {
  const mode = await getOptimizationMode(sb, organizationId);
  const [buyBoard, reorder, pastOrders] = await Promise.all([
    loadBuyBoard(sb, organizationId, mode),
    loadReorderBoard(sb, organizationId),
    listPastOrders(sb, organizationId),
  ]);
  return { buyBoard, reorder, pastOrders };
}
