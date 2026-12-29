import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { MINOR_PATTERN, type Database } from '@procuremate/shared-types';
import { reconcilePurchaseFacts } from './purchase-reconciliation';

const snapshotSchema = z.strictObject({
  facts: z
    .array(
      z.strictObject({
        id: z.uuid(),
        measureKind: z.enum([
          'verified_purchase',
          'supplier_credit',
          'order_commitment',
          'cash_settlement',
          'cash_refund',
        ]),
        amountMinor: z.string().regex(MINOR_PATTERN),
        currency: z.string(),
        exponent: z.number().int(),
        originalEventId: z.uuid().nullable(),
        amountBasis: z.enum(['gross', 'merchandise_net', 'cash']),
      }),
    )
    .min(1)
    .max(1000),
  allocations: z
    .array(
      z.strictObject({
        id: z.uuid(),
        sourceEventId: z.uuid(),
        targetEventId: z.uuid(),
        amountMinor: z.string().regex(MINOR_PATTERN),
      }),
    )
    .max(1000),
});

/** One database snapshot, with no HTTP row-limit truncation or mixed-time reads.
 * Tenant and permission come from the authenticated DB session, never an input org. */
export async function loadPurchaseReconciliation(sb: SupabaseClient<Database>, claimId: string) {
  z.uuid().parse(claimId);
  const { data, error } = await sb.rpc('load_purchase_reconciliation_v1', { p_claim: claimId });
  if (error) throw error;
  if (data === null) return null;
  const snapshot = snapshotSchema.parse(data);
  return reconcilePurchaseFacts(snapshot.facts, snapshot.allocations);
}
