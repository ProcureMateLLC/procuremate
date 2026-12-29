import { describe, it, expect } from 'vitest';
import { resolveTrialBanner } from '../trial-banner';

const NOW = Date.parse('2026-07-15T00:00:00.000Z');
const in10Days = '2026-07-25T00:00:00.000Z';

describe('resolveTrialBanner', () => {
  it('shows for a trialing org with NO card, with days remaining', () => {
    expect(
      resolveTrialBanner(
        { billing_status: 'trialing', trial_ends_at: in10Days, has_payment_method: false },
        NOW,
      ),
    ).toEqual({ daysLeft: 10, ended: false });
  });

  it('hides once a card is on file', () => {
    expect(
      resolveTrialBanner(
        { billing_status: 'trialing', trial_ends_at: in10Days, has_payment_method: true },
        NOW,
      ),
    ).toBeNull();
  });

  it('treats null/undefined has_payment_method as "no card" (still nudges)', () => {
    expect(
      resolveTrialBanner(
        { billing_status: 'trialing', trial_ends_at: in10Days, has_payment_method: null },
        NOW,
      ),
    ).toEqual({ daysLeft: 10, ended: false });
  });

  it('hides when not trialing, or with no trial end, or for a null org', () => {
    expect(
      resolveTrialBanner(
        { billing_status: 'active', trial_ends_at: in10Days, has_payment_method: false },
        NOW,
      ),
    ).toBeNull();
    expect(
      resolveTrialBanner(
        { billing_status: 'trialing', trial_ends_at: null, has_payment_method: false },
        NOW,
      ),
    ).toBeNull();
    expect(resolveTrialBanner(null, NOW)).toBeNull();
  });

  it('clamps a just-ended trial to 0 days and flags it ended', () => {
    expect(
      resolveTrialBanner(
        {
          billing_status: 'trialing',
          trial_ends_at: '2026-07-14T00:00:00.000Z',
          has_payment_method: false,
        },
        NOW,
      ),
    ).toEqual({ daysLeft: 0, ended: true });
  });
});
