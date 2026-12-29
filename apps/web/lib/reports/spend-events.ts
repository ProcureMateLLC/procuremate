import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { one } from '@/lib/supabase/embed';

interface Sb {
  from: SupabaseClient['from'];
}

interface RecForSpend {
  inventory_item_id: string | null;
  canonical_item_id: string | null;
  suggested_unit_price: number | null;
  suggested_vendor: { name: string | null } | { name: string | null }[] | null;
  inventory_items:
    | { display_name: string | null; category: string | null }
    | { display_name: string | null; category: string | null }[]
    | null;
}

/**
 * Preserve the legacy accepted-recommendation intent (PM-257). It is unverified:
 * an accepted price with no quantity is not purchase, payment or receipt evidence,
 * and the canonical spend service excludes it. Best-effort: it reads the
 * rec it was given and inserts one spend_events row; any failure is logged and
 * swallowed so it can never undo the accept that already succeeded. RLS scopes both
 * the read and the insert to the caller's org.
 */
export async function recordAcceptedRecSpend(
  sb: Sb,
  args: { recId: string; organizationId: string },
): Promise<void> {
  try {
    const { data, error } = await sb
      .from('recommendations')
      .select(
        'inventory_item_id, canonical_item_id, suggested_unit_price, suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name), inventory_items(display_name, category)',
      )
      .eq('id', args.recId)
      .maybeSingle();
    if (error || !data) {
      if (error) logger.error('spend-events: rec read failed', { message: error.message });
      return;
    }
    const rec = data as unknown as RecForSpend;
    const item = one(rec.inventory_items);
    const vendor = one(rec.suggested_vendor);
    const unitPrice = rec.suggested_unit_price;

    const { error: insertError } = await sb.from('spend_events').insert({
      organization_id: args.organizationId,
      inventory_item_id: rec.inventory_item_id,
      canonical_item_id: rec.canonical_item_id,
      recommendation_id: args.recId,
      item_name: item?.display_name ?? null,
      vendor_name: vendor?.name ?? null,
      category: item?.category ?? null,
      unit_price: unitPrice,
      // Retain the legacy quote field, never infer a purchased quantity of one.
      quantity: null,
      amount: unitPrice,
      source: 'rec_accepted',
    });
    if (insertError) logger.error('spend-events: insert failed', { message: insertError.message });
  } catch (e) {
    logger.error('spend-events: recordAcceptedRecSpend threw', {
      message: e instanceof Error ? e.message : String(e),
    });
  }
}
