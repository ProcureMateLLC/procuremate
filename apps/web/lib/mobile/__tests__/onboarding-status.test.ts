import { describe, expect, it } from 'vitest';
import { buildMobileOnboardingStatus } from '../onboarding-status';

describe('buildMobileOnboardingStatus', () => {
  it('presents an unaffiliated user without organization fields', () => {
    expect(
      buildMobileOnboardingStatus({
        userId: 'user-1',
        email: 'alex@example.com',
        organizationId: null,
      }),
    ).toEqual({
      state: 'needs_onboarding',
      user: { id: 'user-1', email: 'alex@example.com' },
    });
  });

  it('presents a completed membership with only its organization id', () => {
    expect(
      buildMobileOnboardingStatus({
        userId: 'user-1',
        email: 'alex@example.com',
        organizationId: 'org-1',
      }),
    ).toEqual({
      state: 'ready',
      organizationId: 'org-1',
    });
  });
});
