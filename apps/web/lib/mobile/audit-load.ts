import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { MobileAuditPage } from '@procuremate/shared-types';
import {
  ACTION_CATEGORIES,
  actionLabel,
  categoryLabel,
  groupAuditRows,
  isDestructive,
  summarizeMetadata,
} from '@/lib/history/audit';
import { loadAuditActors, loadAuditLog } from '@/lib/history/audit-load';

export async function loadMobileAudit(
  sb: SupabaseClient<Database>,
  organizationId: string,
  query: { category?: string; actor?: string; cursor: number },
): Promise<MobileAuditPage> {
  const [{ rows, hasMore }, actors] = await Promise.all([
    loadAuditLog(sb, organizationId, {
      category: query.category,
      actor: query.actor,
      page: query.cursor,
      pageSize: 50,
    }),
    loadAuditActors(sb, organizationId),
  ]);
  return {
    rows: groupAuditRows(rows).map(({ row, count }) => ({
      id: row.id,
      label: actionLabel(row.action, row.target_type),
      category: categoryLabel(row.action),
      actorEmail: row.actor_email,
      targetType: row.target_type,
      occurredAt: row.occurred_at,
      detail:
        row.metadata !== null && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
          ? summarizeMetadata(row.metadata) || null
          : null,
      count,
      destructive: isDestructive(row.action),
    })),
    actors,
    categories: ACTION_CATEGORIES.map(({ id, label }) => ({ id, label })),
    nextCursor: hasMore ? String(query.cursor + 1) : null,
  };
}
