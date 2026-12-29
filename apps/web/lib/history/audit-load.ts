import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Enums } from '@procuremate/shared-types/database.types';
import { ACTION_CATEGORIES } from './audit';

export interface AuditQuery {
  category?: string;
  actor?: string;
  location?: string;
  page?: number;
  pageSize?: number;
}

export async function loadAuditLog(
  sb: SupabaseClient<Database>,
  organizationId: string,
  { category, actor, location, page = 0, pageSize = 200 }: AuditQuery = {},
) {
  let query = sb
    .from('audit_log')
    .select('id, action, actor_email, target_type, target_id, metadata, occurred_at')
    .eq('organization_id', organizationId)
    .order('occurred_at', { ascending: false })
    .order('id', { ascending: false })
    .range(page * pageSize, (page + 1) * pageSize);

  const selectedCategory = ACTION_CATEGORIES.find((candidate) => candidate.id === category);
  if (selectedCategory)
    query = query.in('action', selectedCategory.actions as Enums<'audit_action_t'>[]);
  if (actor) query = query.eq('actor_email', actor);
  if (location) query = query.eq('target_id', location);

  const { data, error } = await query;
  if (error) throw new Error('Audit history could not be loaded', { cause: error });
  const rows = data ?? [];
  return { rows: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export async function loadAuditActors(sb: SupabaseClient<Database>, organizationId: string) {
  const { data, error } = await sb
    .from('audit_log')
    .select('actor_email')
    .eq('organization_id', organizationId)
    .not('actor_email', 'is', null)
    .order('occurred_at', { ascending: false })
    .limit(500);
  if (error) throw new Error('Audit people could not be loaded', { cause: error });
  return [
    ...new Set((data ?? []).flatMap((row) => (row.actor_email ? [row.actor_email] : []))),
  ].slice(0, 10);
}
