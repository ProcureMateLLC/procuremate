/**
 * IO shell for `research-sweep-orgs.ts`: reads every workspace with its
 * billing state and active-member count, plus how recently each sweep reached
 * it. Every read is keyset-paged: a list cut off at PostgREST's 1,000-row cap
 * would silently drop workspaces from research, or misplace them in the
 * rotation.
 */
import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { parseLastSweptAt, type ResearchSweepOrg } from './research-sweep-orgs';

type ServiceClient = SupabaseClient<Database>;

/** A workspace as the research rule sees it, before the sweep's own stamp is added. */
export type ResearchSweepFacts = Omit<ResearchSweepOrg, 'lastSweptAt'>;

interface OrganizationRow {
  id: string;
  deleted_at: string | null;
  billing_status: string;
  trial_ends_at: string;
  has_payment_method: boolean;
}

export async function loadResearchSweepFacts(sb: ServiceClient): Promise<ResearchSweepFacts[]> {
  const [orgs, members] = await Promise.all([
    readAllPages<OrganizationRow>('Research sweep workspace', (cursor) => {
      let query = sb
        .from('organizations')
        .select('id, deleted_at, billing_status, trial_ends_at, has_payment_method')
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    readAllPages<{ id: string; organization_id: string }>('Research sweep member', (cursor) => {
      let query = sb
        .from('users')
        .select('id, organization_id')
        .is('removed_at', null)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
  ]);

  const membersByOrg = new Map<string, number>();
  for (const member of members) {
    membersByOrg.set(member.organization_id, (membersByOrg.get(member.organization_id) ?? 0) + 1);
  }
  return orgs.map((org) => ({
    id: org.id,
    deletedAt: org.deleted_at,
    billingStatus: org.billing_status,
    trialEndsAt: org.trial_ends_at,
    hasPaymentMethod: org.has_payment_method,
    activeMembers: membersByOrg.get(org.id) ?? 0,
  }));
}

/**
 * When a sweep last ran for each workspace, from the `org_settings` stamp the
 * sweep writes under `key` (e.g. `buy.last_discovery_at`). A workspace with no
 * readable stamp is absent: it has never been swept.
 */
export async function loadSweepStamps(
  sb: ServiceClient,
  key: string,
): Promise<Map<string, number>> {
  // org_settings is keyed by (organization_id, key), so it pages by organization.
  const rows = await readAllPages<{ id: string; value: unknown }>(
    'Research sweep stamp',
    async (cursor) => {
      let query = sb
        .from('org_settings')
        .select('organization_id, value')
        .eq('key', key)
        .order('organization_id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('organization_id', cursor);
      const { data, error } = await query;
      return {
        data: data?.map((row) => ({ id: row.organization_id, value: row.value })) ?? null,
        error,
      };
    },
  );

  const stamps = new Map<string, number>();
  for (const row of rows) {
    const at = parseLastSweptAt(row.value);
    if (at !== null) stamps.set(row.id, at);
  }
  return stamps;
}

/**
 * Each workspace's newest current vendor quote (epoch ms): how stale its
 * prices are, which is how the weekly pricing sweep rotates.
 */
export async function loadNewestQuoteAt(sb: ServiceClient): Promise<Map<string, number>> {
  const rows = await readAllPages<{ id: string; organization_id: string; quoted_at: string }>(
    'Research sweep quote',
    (cursor) => {
      let query = sb
        .from('vendor_prices')
        .select('id, organization_id, quoted_at')
        .eq('is_current', true)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    },
  );

  const newest = new Map<string, number>();
  for (const row of rows) {
    const at = parseLastSweptAt(row.quoted_at);
    if (at === null) continue;
    const previous = newest.get(row.organization_id);
    if (previous === undefined || at > previous) newest.set(row.organization_id, at);
  }
  return newest;
}
