import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { COHORT_POLICY, cohortConsentCommandSchema, cohortConsentSchema } from './cohort';

type Sb = SupabaseClient<Database>;
export async function loadCohortConsent(sb: Sb, organizationId: string) {
  const { data, error } = await sb
    .from('procurement_cohort_opt_ins')
    .select('*')
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw error;
  if (data && data.organization_id !== organizationId) throw Error('Consent tenant mismatch');
  return cohortConsentSchema.parse({
    organizationId,
    revision: data?.revision ?? 0,
    optedIn: data?.opted_in ?? false,
    policyVersion: data?.policy_version ?? COHORT_POLICY,
    updatedAt: data?.updated_at ?? null,
  });
}
export async function mutateCohortConsent(sb: Sb, organizationId: string, raw: unknown) {
  const command = cohortConsentCommandSchema.parse(raw);
  const { data, error } = await sb.rpc('mutate_procurement_cohort_consent_v1', {
    p_command: command as Json,
  });
  if (error) return { consent: null, error };
  const consent = cohortConsentSchema.parse(data);
  if (consent.organizationId !== organizationId) throw Error('Consent tenant mismatch');
  return { consent, error: null };
}
