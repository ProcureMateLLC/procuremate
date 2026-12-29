import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ALL_VERTICALS, type Database, type Json, type Vertical } from '@procuremate/shared-types';
import {
  buildCohort,
  cohortQuarter,
  cohortItemSchema,
  COHORT_POLICY,
  type CohortBatch,
} from './cohort';

type PrivilegedRpc = Pick<SupabaseClient<Database>, 'rpc'>;
/** Source snapshots serialize rights and restriction invalidation with publication.
 * The actual private source implementation is createCohortSource; doubles belong
 * only in tests. The SQL publication receipt rejects a stale or invented batch. */
export interface CohortSource {
  withAuthorizedQuarter<T>(
    quarter: string,
    consume: (batch: CohortBatch) => Promise<T>,
  ): Promise<T>;
}
export async function rebuildCohort(
  sb: PrivilegedRpc,
  source: CohortSource,
  quarter: string,
  now: () => Date,
) {
  cohortQuarter(quarter, now().toISOString());
  return source.withAuthorizedQuarter(quarter, async (batch) => {
    if (batch.quarter !== quarter) throw Error('Source quarter mismatch');
    const epoch = await sb.rpc('procurement_cohort_epoch_v1');
    if (epoch.error) throw epoch.error;
    const expected = z.string().regex(/^\d+$/).parse(epoch.data);
    const release = buildCohort(batch, now().toISOString());
    const result = await sb.rpc('publish_procurement_cohort_v1', {
      p_expected_epoch: expected,
      p_release: release as Json,
    });
    if (result.error) throw result.error;
    return z
      .strictObject({ releaseIds: z.array(z.uuid()).max(11), epoch: z.string().regex(/^\d+$/) })
      .parse(result.data);
  });
}
/** Called by the actual source restriction/deletion consumer before it acknowledges
 * that change. This invalidates aggregates; P14 still owns file/deletion lifecycle. */
export async function invalidateCohortSource(sb: PrivilegedRpc, organizationId: string) {
  const result = await sb.rpc('invalidate_procurement_cohort_v1', {
    p_organization_id: z.uuid().parse(organizationId),
  });
  if (result.error) throw result.error;
  return z.string().regex(/^\d+$/).parse(result.data);
}
const approvalSchema = z.strictObject({
  organizationId: z.uuid(),
  vertical: z.enum(ALL_VERTICALS),
  releaseId: z.uuid(),
  policyVersion: z.literal(COHORT_POLICY),
  privacyReviewId: z.uuid(),
  realDataReceiptId: z.uuid(),
  evidence: z.literal('real_eligible'),
  checkedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
});
/** Separate human privacy and actual eligible-data acceptance. There is deliberately
 * no production default or boolean/environment escape hatch. Test doubles are tests only. */
export interface CohortServingApproval {
  current(scope: {
    organizationId: string;
    vertical: Vertical;
  }): Promise<z.infer<typeof approvalSchema> | null>;
}
const releaseSchema = z.strictObject({
  releaseId: z.uuid(),
  policyVersion: z.literal(COHORT_POLICY),
  quarter: z.string().regex(/^20\d{2}-Q[1-4]$/),
  vertical: z.enum(ALL_VERTICALS),
  expiresAt: z.iso.datetime({ offset: true }),
  items: z.array(cohortItemSchema).max(20),
});
/** No client-selected quarter/filter and no application cache. Every read checks
 * actual acceptance plus the database epoch, source expiry and live organization consent. */
export async function loadApprovedCohort(
  sb: PrivilegedRpc,
  scope: { organizationId: string; vertical: Vertical },
  approval: CohortServingApproval,
  now: () => Date,
) {
  z.uuid().parse(scope.organizationId);
  const raw = await approval.current(scope);
  if (!raw) return null;
  const accepted = approvalSchema.parse(raw),
    time = now().getTime();
  if (
    accepted.organizationId !== scope.organizationId ||
    accepted.vertical !== scope.vertical ||
    Date.parse(accepted.checkedAt) > time ||
    time - Date.parse(accepted.checkedAt) > 60_000 ||
    Date.parse(accepted.expiresAt) <= time
  )
    return null;
  const result = await sb.rpc('read_procurement_cohort_v1', {
    p_release_id: accepted.releaseId,
    p_organization_id: scope.organizationId,
  });
  if (result.error) throw result.error;
  if (!result.data) return null;
  const release = releaseSchema.parse(result.data);
  if (
    release.releaseId !== accepted.releaseId ||
    release.vertical !== scope.vertical ||
    Date.parse(release.expiresAt) <= now().getTime()
  )
    return null;
  cohortQuarter(release.quarter, now().toISOString());
  return release;
}
