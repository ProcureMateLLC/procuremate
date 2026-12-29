import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { readAllPages, KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import { posSnapshotSchema, posSourceContextSchema } from './contracts';
import { buildPosShadowReview } from './normalize';

/** Authenticated user client/RLS. Never replace unavailable source evidence with an empty queue. */
export async function loadPosShadowReview(sb: SupabaseClient<Database>, organizationId: string) {
  const rows = await readAllPages<Database['public']['Tables']['pos_shadow_observations']['Row']>(
    'POS shadow evidence',
    (cursor) => {
      let query = sb
        .from('pos_shadow_observations')
        .select('*')
        .eq('organization_id', organizationId)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    },
  );
  if (rows.some((r) => r.organization_id !== organizationId))
    throw Error('POS shadow scope mismatch');
  return buildPosShadowReview(
    rows.map((r) => ({
      ...posSourceContextSchema.parse({
        organizationId: r.organization_id,
        provider: r.provider,
        connectionId: r.connection_id,
        sourceReceiptId: r.source_receipt_id,
      }),
      id: r.id,
      ingestedAt: r.ingested_at,
      snapshot: posSnapshotSchema.parse(r.snapshot),
    })),
  );
}
