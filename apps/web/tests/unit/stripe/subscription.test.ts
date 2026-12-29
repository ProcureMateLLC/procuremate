import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

const subCreate = vi.fn();
const subList = vi.fn();
const validatePlanPrices = vi.fn();
vi.mock('@/lib/stripe/plan-subscription', () => ({
  validatePlanPrices: (...a: unknown[]) => validatePlanPrices(...a),
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ subscriptions: { create: subCreate, list: subList } }),
  STRIPE_PRICES: { starter: () => 'price_base' },
}));

import { createTrialSubscription, TRIAL_DAYS } from '@/lib/stripe/subscription';

const subUpsert = vi.fn();
const orgUpdate = vi.fn();

/** Minimal Supabase stub — `existing` is what the idempotency lookup finds. */
function makeSb(existing: Record<string, unknown> | null): SupabaseClient<Database> {
  return {
    from: (table: string) => {
      if (table === 'subscriptions') {
        return {
          select: () => ({
            eq: () => ({ limit: () => ({ maybeSingle: async () => ({ data: existing }) }) }),
          }),
          upsert: subUpsert,
        };
      }
      if (table === 'organizations') {
        return { update: () => ({ eq: orgUpdate }) };
      }
      throw new Error(`unexpected table ${table}`);
    },
  } as unknown as SupabaseClient<Database>;
}

beforeEach(() => {
  vi.clearAllMocks();
  subList.mockResolvedValue({ data: [], has_more: false });
  validatePlanPrices.mockResolvedValue({
    starter: 'price_base',
    pro: 'price_pro',
    camera: 'price_camera',
  });
  subUpsert.mockResolvedValue({ error: null });
  orgUpdate.mockResolvedValue({ error: null });
  subCreate.mockResolvedValue({
    id: 'sub_new',
    status: 'trialing',
    trial_end: 1735689600,
    cancel_at_period_end: false,
    items: { data: [{ current_period_start: 1730000000, current_period_end: 1732592000 }] },
  });
});

describe('createTrialSubscription', () => {
  it('is idempotent — does NOT create a second Stripe subscription when one already exists', async () => {
    const sb = makeSb({ stripe_subscription_id: 'sub_existing' });
    const result = await createTrialSubscription(sb, {
      organizationId: 'org_1',
      customerId: 'cus_1',
    });
    expect(result.created).toBe(false);
    expect(subCreate).not.toHaveBeenCalled(); // guards against double-billing
  });

  it('creates a trial sub with pause-on-no-card when none exists', async () => {
    const sb = makeSb(null);
    const result = await createTrialSubscription(sb, {
      organizationId: 'org_1',
      customerId: 'cus_1',
    });
    expect(result.created).toBe(true);
    expect(subCreate).toHaveBeenCalledTimes(1);
    expect(subCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_1',
        trial_period_days: TRIAL_DAYS,
        trial_settings: { end_behavior: { missing_payment_method: 'pause' } },
      }),
      // Idempotency backstop against a double Stripe sub when the local upsert fails.
      { idempotencyKey: 'trial-sub-org_1' },
    );
    expect(subUpsert).toHaveBeenCalledTimes(1);
  });
});

it('does not recreate a trial when Stripe already has one but its local mirror is missing', async () => {
  subList.mockResolvedValue({ data: [{ status: 'trialing' }], has_more: false });
  expect(
    await createTrialSubscription(makeSb(null), { organizationId: 'org_1', customerId: 'cus_1' }),
  ).toEqual({ created: false, trialEnd: null });
  expect(subCreate).not.toHaveBeenCalled();
});
it('never creates a trial using a mispriced catalog item', async () => {
  validatePlanPrices.mockRejectedValue(new Error('bad catalog'));
  await expect(
    createTrialSubscription(makeSb(null), { organizationId: 'org_1', customerId: 'cus_1' }),
  ).rejects.toThrow('bad catalog');
  expect(subCreate).not.toHaveBeenCalled();
});
