import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, ok, failInternal, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('reorder_threshold_proposals')
      .select(
        'id, inventory_item_id, suggested_value, basis, status, inventory_items(display_name, reorder_point)',
      )
      .eq('id', id)
      .maybeSingle();

    if (error) return failInternal(error);
    if (!data) return fail('Proposal not found', 404);
    if (data.status !== 'pending') return fail('Proposal already decided', 409);

    const item = Array.isArray(data.inventory_items)
      ? data.inventory_items[0]
      : data.inventory_items;
    const basis = data.basis as { burnRatePerDay: number | null; leadDays: number; source: string };

    return ok({
      id: data.id,
      inventoryItemId: data.inventory_item_id,
      itemName: item?.display_name ?? '—',
      suggestedValue: data.suggested_value,
      currentReorderPoint: item?.reorder_point ?? null,
      basis,
    });
  } catch (error) {
    return fromError(error);
  }
}
