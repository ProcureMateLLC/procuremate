import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadSpendMetricsV1, SpendReadError } from './spend-metrics-load';
import { spendRequestSchema } from './spend-metrics';

const inputSchema = z.strictObject({ factId: z.uuid(), scope: spendRequestSchema });
export async function loadSpendEvidence(sb: SupabaseClient<Database>, org: string, input: unknown) {
  const { factId, scope } = inputSchema.parse(input);
  // The exact page is rechecked through C04, including current source restrictions.
  const metrics = await loadSpendMetricsV1(sb, org, scope);
  const fact = metrics.facts.find((f) => f.id === factId);
  if (!fact)
    throw new SpendReadError('This evidence is no longer in the report. Reload it.', '40001');
  const { data: claim, error: claimError } = await sb
    .from('purchase_source_claims')
    .select('id,provider,revision,receipt')
    .eq('organization_id', org)
    .eq('id', fact.claimId)
    .maybeSingle();
  if (claimError) throw new Error('Evidence could not be loaded');
  const receipt = z.object({ evidenceId: z.uuid() }).safeParse(claim?.receipt);
  if (!claim || !receipt.success)
    throw new SpendReadError('Private evidence is unavailable for this account.', '42501');
  const { data: evidence, error } = await sb
    .from('purchase_evidence')
    .select(
      'id,document_id,document_type,invoice_id,business_date,source_occurred_at,ingested_at,transform_version',
    )
    .eq('organization_id', org)
    .eq('claim_id', fact.claimId)
    .eq('id', receipt.data.evidenceId)
    .eq('own_analytics', true)
    .maybeSingle();
  if (error) throw new Error('Evidence could not be loaded');
  if (!evidence)
    throw new SpendReadError('Private evidence is unavailable for this account.', '42501');
  let reviewId: string | null = null;
  if (evidence.invoice_id) {
    const { data: review, error: reviewError } = await sb
      .from('invoice_capture_reviews')
      .select('id')
      .eq('organization_id', org)
      .eq('id', evidence.invoice_id)
      .maybeSingle();
    if (reviewError) throw new Error('Review source could not be loaded');
    reviewId = review?.id ?? null;
  }
  return {
    factId: fact.id,
    claimId: claim.id,
    provider: claim.provider,
    revision: claim.revision,
    evidence,
    reviewId,
  };
}
