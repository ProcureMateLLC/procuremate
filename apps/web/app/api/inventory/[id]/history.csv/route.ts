import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { csvResponse } from '@/lib/reports/csv';
import { fail, failInternal, fromError } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

/**
 * Per-item history CSV export.
 *
 *   GET /api/inventory/<uuid>/history.csv
 *
 * Returns every inventory_changes row tied to the item, oldest-first.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Not found', 404);
    const supabase = await createClient();

    const { data: item } = await supabase
      .from('inventory_items')
      .select('id, display_name')
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (!item) return fail('Not found', 404);

    const { data: rows, error } = await supabase
      .from('inventory_changes')
      .select('created_at, source, quantity_delta, notes')
      .eq('inventory_item_id', id)
      .eq('organization_id', session.organizationId)
      .order('created_at');
    if (error) return failInternal(error);

    const formatted = (rows ?? []).map((r) => ({
      date: r.created_at,
      direction: r.quantity_delta > 0 ? 'in' : 'out',
      quantity: Math.abs(r.quantity_delta),
      source: r.source,
      notes: r.notes ?? '',
    }));

    const filename = `${item.display_name.toLowerCase().replace(/\s+/g, '-')}-history.csv`;
    return csvResponse(formatted, filename);
  } catch (error) {
    return fromError(error);
  }
}
