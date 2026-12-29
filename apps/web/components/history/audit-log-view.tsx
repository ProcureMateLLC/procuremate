import { ScrollText, Cog } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { timeAgo } from '@/lib/utils/format';
import { cn } from '@/lib/utils/cn';
import { AuditFilterBar } from '@/components/history/audit-filter-bar';
import {
  ACTION_CATEGORIES,
  actionLabel,
  categoryLabel,
  groupAuditRows,
  isDestructive,
  summarizeMetadata,
} from '@/lib/history/audit';
import { loadAuditLog, loadAuditActors } from '@/lib/history/audit-load';

/*
 * Audit log view — admin-level actions across the org (audit_log table).
 * Lives on the History page as the "Audit log" tab. Inventory deltas are the
 * sibling "Changes" tab; this is for security and compliance.
 */

const PAGE_SIZE = 200;

export async function AuditLogView({
  organizationId,
  category,
  actor,
  location,
}: {
  organizationId: string;
  category?: string;
  actor?: string;
  /** A room or building id — narrows the trail to events targeting it. */
  location?: string;
}) {
  const supabase = await createClient();

  const [{ rows }, distinctActors, { data: buildings }, { data: rooms }] = await Promise.all([
    loadAuditLog(supabase, organizationId, { category, actor, location, pageSize: PAGE_SIZE }),
    loadAuditActors(supabase, organizationId),
    supabase
      .from('locations')
      .select('id, name')
      .eq('organization_id', organizationId)
      .order('name'),
    supabase.from('rooms').select('id, name').eq('organization_id', organizationId).order('name'),
  ]);

  // Buildings first, then rooms (Unassigned last), each labeled by tier so the
  // chip row reads cleanly when both share the "location" filter.
  const locationOptions = [
    ...(buildings ?? []).map((b) => ({ id: b.id, label: b.name, tier: 'Location' })),
    ...(rooms ?? [])
      .filter((r) => r.name.toLowerCase() !== 'unassigned')
      .map((r) => ({ id: r.id, label: r.name, tier: 'Room' })),
  ];

  const filtersActive = Boolean(category) || Boolean(actor) || Boolean(location);

  const groups = groupAuditRows(rows);

  return (
    <div className="space-y-4">
      <p className="text-body-sm text-navy-60">
        Every admin-level action across your organization — for security and compliance. Inventory
        deltas live on the Changes tab.
      </p>

      <AuditFilterBar
        current={{ category, actor, location }}
        categories={ACTION_CATEGORIES.map((c) => ({ id: c.id, label: c.label }))}
        locationOptions={locationOptions}
        distinctActors={distinctActors}
      />

      {rows.length === 0 ? (
        <EmptyState
          icon={<ScrollText className="h-6 w-6" />}
          title={filtersActive ? 'No matches' : 'No admin actions yet'}
          description={
            filtersActive
              ? 'Try clearing the filters above to see more entries.'
              : 'Once teammates invite users, change settings, or remove cameras, those events will appear here.'
          }
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <ul className="divide-y divide-border">
              {groups.map(({ row, count }) => {
                const meta = (row.metadata ?? null) as Record<string, unknown> | null;
                const isSystem = !row.actor_email;
                return (
                  <li
                    key={row.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className={cn(
                          'mt-0.5 flex h-7 w-7 flex-none items-center justify-center rounded-full text-tiny font-semibold uppercase',
                          isSystem ? 'bg-navy-10 text-navy-50' : 'bg-aqua-soft text-navy',
                        )}
                        aria-hidden
                      >
                        {isSystem ? (
                          <Cog className="h-3.5 w-3.5" />
                        ) : (
                          actorInitials(row.actor_email)
                        )}
                      </span>
                      <div className="min-w-0">
                        <p className="font-medium text-navy">
                          {actionLabel(row.action, row.target_type)}
                          {count > 1 && (
                            <span className="ml-2 text-tiny font-semibold text-navy-50">
                              {count}×
                            </span>
                          )}
                        </p>
                        <p className="mt-0.5 text-tiny font-medium text-navy-50">
                          {row.actor_email ?? 'System'} ·{' '}
                          {count > 1
                            ? `last ${timeAgo(row.occurred_at)}`
                            : timeAgo(row.occurred_at)}
                        </p>
                        {meta && Object.keys(meta).length > 0 && (
                          <p className="mt-1 text-body-sm text-navy-60">
                            {summarizeMetadata(meta)}
                          </p>
                        )}
                      </div>
                    </div>
                    <Badge variant={isDestructive(row.action) ? 'warning' : 'secondary'}>
                      {categoryLabel(row.action)}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      <p className="text-tiny font-medium uppercase tracking-wider text-navy-50">
        Showing the most recent {PAGE_SIZE} entries.
      </p>
    </div>
  );
}

// Two-letter initials from an actor's email local part, for the row avatar.
function actorInitials(email: string | null): string {
  if (!email) return '?';
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]+/).filter(Boolean);
  const letters = (parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : local.slice(0, 2)) || '?';
  return letters.toUpperCase();
}
