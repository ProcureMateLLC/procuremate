import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { posSnapshotSchema, posSourceContextSchema } from '@/lib/pos/contracts';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { buildPosConsumption } from './pos-consumption';

const rowSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  connection_id: z.uuid(),
  provider: z.enum(['clover', 'square', 'toast']),
  source_receipt_id: z.uuid(),
  ingested_at: z.iso.datetime({ offset: true }),
  snapshot: posSnapshotSchema,
});

/** Only receipted, tenant-authorized count evidence. No fallback for a failed read. */
export async function loadPosConsumption(
  sb: { from: SupabaseClient['from'] },
  organizationId: string,
) {
  const rows = await readAllPages<z.infer<typeof rowSchema>>('POS consumption', async (cursor) => {
    let query = sb
      .from('pos_consumption_evidence_v1')
      .select(
        'id, organization_id, connection_id, provider, source_receipt_id, ingested_at, snapshot',
      )
      .eq('organization_id', organizationId)
      .order('id', { ascending: true })
      .limit(KEYSET_PAGE_SIZE);
    if (cursor) query = query.gt('id', cursor);
    const { data, error } = await query;
    return {
      data: error ? null : (data?.map((row: unknown) => rowSchema.parse(row)) ?? null),
      error,
    };
  });
  if (rows.some((row) => row.organization_id !== organizationId))
    throw new Error('POS consumption scope mismatch');
  // Read the entire revision chain before applying date/item filters. Filtering
  // first could hide a restricted predecessor or changed-date/identity revision.
  return buildPosConsumption(
    rows.map((row) => ({
      ...posSourceContextSchema.parse({
        organizationId: row.organization_id,
        connectionId: row.connection_id,
        provider: row.provider,
        sourceReceiptId: row.source_receipt_id,
      }),
      id: row.id,
      ingestedAt: row.ingested_at,
      snapshot: row.snapshot,
    })),
  );
}
