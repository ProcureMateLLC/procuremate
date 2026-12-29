import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, ok, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { cameraDisplayName } from '@/lib/cameras/display-name';

/**
 * Global search across inventory + activity.
 *
 * Returns up to 10 inventory items matching the query, the 5 most recent
 * inventory_changes whose item name matches, and 5 cameras whose displayed name matches.
 *
 *   GET /api/search?q=tooth
 */

interface SearchResult {
  inventory: {
    id: string;
    display_name: string;
    quantity_on_hand: number;
    category: string | null;
  }[];
  activity: {
    id: string;
    item_name: string;
    quantity_delta: number;
    source: string;
    created_at: string;
  }[];
  cameras: { id: string; label: string }[];
}

export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const q = (new URL(req.url).searchParams.get('q') ?? '').trim();
    if (q.length < 2) {
      return ok({ inventory: [], activity: [], cameras: [] } satisfies SearchResult);
    }

    const supabase = await createClient();
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;

    const [inventoryRes, activityRes, cameraRes] = await Promise.all([
      supabase
        .from('inventory_items')
        .select('id, display_name, quantity_on_hand, category')
        .eq('organization_id', session.organizationId)
        .ilike('display_name', like)
        .order('quantity_on_hand', { ascending: false })
        .limit(10),
      supabase
        .from('inventory_changes')
        .select('id, source, quantity_delta, created_at, inventory_items(display_name)')
        .eq('organization_id', session.organizationId)
        .order('created_at', { ascending: false })
        .limit(40),
      supabase
        .from('cameras')
        .select(
          'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
        )
        .eq('organization_id', session.organizationId)
        .order('id'),
    ]);

    const activity = (activityRes.data ?? [])
      .map((r) => {
        const item = Array.isArray(r.inventory_items) ? r.inventory_items[0] : r.inventory_items;
        return item?.display_name.toLowerCase().includes(q.toLowerCase())
          ? {
              id: r.id,
              item_name: item.display_name,
              quantity_delta: r.quantity_delta,
              source: r.source,
              created_at: r.created_at,
            }
          : null;
      })
      .filter(Boolean)
      .slice(0, 5) as SearchResult['activity'];

    return ok({
      inventory: inventoryRes.data ?? [],
      activity,
      cameras: (cameraRes.data ?? [])
        .map((c) => ({ id: c.id, label: cameraDisplayName(c.rooms, c.id) }))
        .filter((camera) => camera.label.toLowerCase().includes(q.toLowerCase()))
        .slice(0, 5),
    } satisfies SearchResult);
  } catch (error) {
    return fromError(error);
  }
}
