import type { MobileOnboardingStatus } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildMobileOnboardingStatus } from './onboarding-status';

export interface MobileOnboardingIdentity {
  userId: string;
  email: string;
}

export async function loadMobileOnboardingStatus(
  sb: Pick<SupabaseClient<Database>, 'from'>,
  identity: MobileOnboardingIdentity,
): Promise<MobileOnboardingStatus> {
  const { data, error } = await sb
    .from('users')
    .select('organization_id')
    .eq('id', identity.userId)
    .is('removed_at', null)
    .maybeSingle();

  if (error) {
    throw new Error('Could not load onboarding status');
  }

  return buildMobileOnboardingStatus({
    userId: identity.userId,
    email: identity.email,
    organizationId: data?.organization_id ?? null,
  });
}
