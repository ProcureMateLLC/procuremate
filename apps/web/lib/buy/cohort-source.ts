import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { cohortBatchSchema } from './cohort';
import type { CohortSource } from './cohort-build';

const organizationId = z.uuid();
const reference = z.string().trim().min(3).max(300);
const expiresAt = z.iso.datetime({ offset: true });
export const cohortSourceReviewSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('verify_business'),
    organizationId,
    identityDigest: z.string().regex(/^[a-f0-9]{64}$/),
    reference,
    expiresAt,
  }),
  z.strictObject({
    action: z.literal('authorize_file'),
    organizationId,
    requestId: z.uuid(),
    uploaderId: z.uuid(),
    fileHash: z.string().regex(/^[a-f0-9]{64}$/),
    namespace: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    reference,
    expiresAt,
    originalOperatorFile: z.literal(true),
  }),
  z.strictObject({ action: z.literal('revoke_file'), organizationId, receiptId: z.uuid() }),
  z.strictObject({ action: z.literal('revoke_business'), organizationId }),
]);

/** Real private source snapshot. Publication atomically rechecks its epoch,
 * original source lineage and human authority; a withdrawal during computation
 * rejects the commit. There is no worker-issued source permission. */
export function createCohortSource(sb: Pick<SupabaseClient<Database>, 'rpc'>): CohortSource {
  return {
    async withAuthorizedQuarter(quarter, consume) {
      const result = await sb.rpc('read_procurement_cohort_source_v1', { p_quarter: quarter });
      if (result.error) throw result.error;
      return consume(cohortBatchSchema.parse(result.data));
    },
  };
}
