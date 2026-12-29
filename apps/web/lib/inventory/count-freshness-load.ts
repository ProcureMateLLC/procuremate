/**
 * IO shell for count freshness (sub-project C, PM-410). One query per org:
 * every room with its newest `scan_commits` row embedded (the FK
 * `scan_commits_room_id_fkey` lets PostgREST order and cap the embed per
 * parent). The receipt is read whole — there is no server-side array length in
 * a PostgREST select — and `applied.length` is counted here. Org-scoped by
 * explicit filter + RLS (select is granted on both tables).
 */
import type { Database } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { deriveCountFreshness, type CountFreshness } from './count-freshness';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

interface LatestCommitEmbed {
  created_at: string;
  line_count: number;
  receipt: unknown;
}

interface RoomRow {
  id: string;
  scan_commits: LatestCommitEmbed[] | LatestCommitEmbed | null;
}

/** The newest commit the embed carried, whichever shape PostgREST used for it. */
function latestCommit(embed: RoomRow['scan_commits']): LatestCommitEmbed | null {
  return (Array.isArray(embed) ? embed[0] : embed) ?? null;
}

/** `applied.length` from a `commit_scan_count` receipt; anything else counts as no drift. */
function appliedCount(receipt: unknown): number {
  if (typeof receipt !== 'object' || receipt === null) return 0;
  const applied = (receipt as { applied?: unknown }).applied;
  return Array.isArray(applied) ? applied.length : 0;
}

/**
 * Freshness for every room of the org, keyed by room id. A room that has never
 * been counted is present as tier `never` — the caller never has to special-case
 * a missing key.
 */
export async function loadRoomCountFreshness(
  sb: Sb,
  organizationId: string,
  now: string,
): Promise<Record<string, CountFreshness>> {
  const { data, error } = await sb
    .from('rooms')
    .select('id, scan_commits(created_at, line_count, receipt)')
    .eq('organization_id', organizationId)
    .order('created_at', { referencedTable: 'scan_commits', ascending: false })
    .limit(1, { referencedTable: 'scan_commits' });
  if (error) throw new Error(error.message);

  const byRoom: Record<string, CountFreshness> = {};
  for (const room of (data ?? []) as unknown as RoomRow[]) {
    const commit = latestCommit(room.scan_commits);
    byRoom[room.id] = deriveCountFreshness({
      lastCountedAt: commit?.created_at ?? null,
      lastCountDrift: commit
        ? { differed: appliedCount(commit.receipt), lines: commit.line_count }
        : null,
      now,
    });
  }
  return byRoom;
}
