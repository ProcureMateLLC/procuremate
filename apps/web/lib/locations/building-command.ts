/**
 * Creating and deleting a building: the one seam behind POST/DELETE
 * /api/buildings and Argus's `add-building` / `remove-building` actions, so the
 * button and the chat card can never drift about what either does — the RPC and
 * the audit row.
 *
 * There is deliberately NO billing here. Adding a building used to raise a
 * per-location add-on before the create and reconcile afterwards; #740
 * ("replace building charges with Starter and Pro plans") removed that, so a
 * building is included in every plan and creating one never changes what the
 * workspace pays. Do not reintroduce a charge on this path without changing the
 * plan model with it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { createBuilding, deleteBuilding } from '@/lib/locations/building-writes';
import { audit } from '@/lib/audit/log';

type Sb = SupabaseClient<Database>;

export async function createBuildingCommand(
  sb: Sb,
  session: SessionContext,
  input: { name: string; address?: string | null },
): Promise<string> {
  const id = await createBuilding(sb, input.name, input.address ?? undefined);
  await audit(session, 'building_created', {
    target_type: 'building',
    target_id: id,
    metadata: { name: input.name },
  });
  return id;
}

/**
 * Delete a building. The `delete_building` RPC refuses one that still holds
 * rooms, so the refusal the caller relays is the database's, not a check
 * repeated here.
 */
export async function deleteBuildingCommand(
  sb: Sb,
  session: SessionContext,
  id: string,
): Promise<void> {
  await deleteBuilding(sb, id);
  await audit(session, 'building_deleted', { target_type: 'building', target_id: id });
}
