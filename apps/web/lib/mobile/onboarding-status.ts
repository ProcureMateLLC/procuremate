import type { MobileOnboardingStatus } from '@procuremate/shared-types';

export interface MobileOnboardingStatusInput {
  userId: string;
  email: string;
  organizationId: string | null;
}

export function buildMobileOnboardingStatus(
  input: MobileOnboardingStatusInput,
): MobileOnboardingStatus {
  if (input.organizationId) {
    return {
      state: 'ready',
      organizationId: input.organizationId,
    };
  }

  return {
    state: 'needs_onboarding',
    user: {
      id: input.userId,
      email: input.email,
    },
  };
}
