import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { automaticPolicySchema, automaticPolicyCommandSchema } from './automatic-policy';

type Sb = SupabaseClient<Database>;
type PolicyRow = Database['public']['Tables']['automatic_order_policies']['Row'];
export function policyFromRow(row: PolicyRow, organizationId: string) {
  if (row.organization_id !== organizationId) throw Error('Policy scope mismatch');
  return automaticPolicySchema.parse({
    organizationId: row.organization_id,
    revision: row.revision,
    mode: row.mode,
    config: row.config,
    bindings: row.bindings,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    authorizedBy: row.authorized_by,
    authorizedAt: row.authorized_at,
  });
}
export async function loadAutomaticPolicy(sb: Sb, organizationId: string) {
  const { data, error } = await sb
    .from('automatic_order_policies')
    .select('*')
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw error;
  return data ? policyFromRow(data, organizationId) : null;
}
export async function mutateAutomaticPolicy(sb: Sb, organizationId: string, raw: unknown) {
  const { expectedRevision, ...command } = automaticPolicyCommandSchema.parse(raw);
  const { data, error } = await sb.rpc('mutate_automatic_policy_v1', {
    p_expected_revision: expectedRevision,
    p_command: command as Json,
  });
  if (error) return { policy: null, error };
  return { policy: policyFromRow(data, organizationId), error: null };
}
export interface AutomaticPolicyItem {
  id: string;
  productId: string;
  roomId: string;
  destinationId: string;
  label: string;
  baseUnit: string;
}
/** Existing room stock/catalog only. Never substitutes an unknown unit with 'each'. */
export async function loadAutomaticPolicyItems(
  sb: Sb,
  organizationId: string,
): Promise<AutomaticPolicyItem[]> {
  const [items, rooms] = await Promise.all([
    readAllPages('policy items', (cursor) => {
      let q = sb
        .from('inventory_items')
        .select('id,canonical_item_id,room_id,display_name,unit')
        .eq('organization_id', organizationId)
        .is('removed_at', null)
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) q = q.gt('id', cursor);
      return q;
    }),
    readAllPages('policy rooms', (cursor) => {
      let q = sb
        .from('rooms')
        .select('id,name,location_id')
        .eq('organization_id', organizationId)
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) q = q.gt('id', cursor);
      return q;
    }),
  ]);
  return items.flatMap((i) => {
    const room = rooms.find((r) => r.id === i.room_id);
    if (!room?.location_id || !i.unit?.trim()) return [];
    return [
      {
        id: i.id,
        productId: i.canonical_item_id ?? i.id,
        roomId: room.id,
        destinationId: room.location_id,
        label: `${i.display_name} · ${room.name}`,
        baseUnit: i.unit.trim(),
      },
    ];
  });
}
