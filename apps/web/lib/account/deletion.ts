import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { z } from 'zod';

export const accountDeletionCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('request'), confirmation: z.literal('DELETE MY ACCOUNT') }).strict(),
  z.object({ action: z.literal('cancel') }).strict(),
]);

const receiptSchema = z
  .object({
    status: z.enum(['none', 'pending', 'processing', 'cancelled']),
    requestedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export async function loadAccountDeletion(client: SupabaseClient<Database>, userId: string) {
  const { data, error } = await client
    .from('account_deletion_requests')
    .select('status, requested_at')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return receiptSchema.parse({
    status: data?.status ?? 'none',
    requestedAt: data?.requested_at ?? null,
  });
}

export function parseAccountDeletionReceipt(value: unknown) {
  return receiptSchema.parse(value);
}
