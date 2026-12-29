import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

const { loadBillingPlanMock } = vi.hoisted(() => ({ loadBillingPlanMock: vi.fn() }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: loadBillingPlanMock }));
import { loadCameraPlanAccess } from '../camera-access';

function client(
  count: number | null,
  error: unknown = null,
  billing_status = 'active',
  trial_ends_at = 'invalid',
  has_payment_method = false,
) {
  const result = { count, error };
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    or: vi.fn().mockResolvedValue(result),
    single: vi.fn().mockResolvedValue({
      data: { billing_status, trial_ends_at, has_payment_method },
      error: null,
    }),
  };
  return { sb: { from: vi.fn(() => chain) } as unknown as SupabaseClient<Database>, chain };
}

describe('camera plan access', () => {
  beforeEach(() => {
    loadBillingPlanMock.mockResolvedValue({ plan: 'pro', extraCameras: 0 });
  });

  it('permits an actual Starter trial camera and rejects excess allocation', async () => {
    loadBillingPlanMock.mockResolvedValue({ plan: 'starter', extraCameras: 0 });
    const end = new Date(Date.now() + 30 * 86400000).toISOString();
    expect(await loadCameraPlanAccess(client(1, null, 'trialing', end).sb, 'org')).toMatchObject({
      allowed: true,
      capacity: 1,
    });
    expect(await loadCameraPlanAccess(client(2, null, 'trialing', end).sb, 'org')).toMatchObject({
      allowed: false,
      capacity: 1,
    });
    expect(
      await loadCameraPlanAccess(client(1, null, 'trialing', new Date().toISOString()).sb, 'org'),
    ).toMatchObject({ allowed: false, capacity: 0 });
  });

  it('Starter cannot monitor existing legacy cameras', async () => {
    loadBillingPlanMock.mockResolvedValue({ plan: 'starter', extraCameras: 0 });
    expect(await loadCameraPlanAccess(client(1).sb, 'org')).toMatchObject({
      allowed: false,
      capacity: 0,
      allocated: 1,
    });
  });

  it.each([true, false])(
    'keeps the card-aware trial allowance with browser rows excluded (card=%s)',
    async (hasCard) => {
      loadBillingPlanMock.mockResolvedValue({ plan: 'pro', extraCameras: 2 });
      const end = new Date(Date.now() + 30 * 86400000).toISOString();
      const { sb, chain } = client(2, null, 'trialing', end, hasCard);
      expect(await loadCameraPlanAccess(sb, 'org')).toMatchObject({
        allowed: hasCard,
        capacity: hasCard ? 3 : 1,
        allocated: 2,
        trialEndsAt: hasCard ? null : end,
      });
      expect(chain.not).toHaveBeenCalledWith('connection_type', 'in', '(webcam,phone)');
    },
  );

  it('Pro includes one camera regardless of buildings or rooms', async () => {
    const { sb, chain } = client(1);
    expect(await loadCameraPlanAccess(sb, 'org')).toMatchObject({ allowed: true, capacity: 1 });
    expect(chain.eq).toHaveBeenCalledWith('organization_id', 'org');
    expect(chain.not).toHaveBeenCalledWith('connection_type', 'in', '(webcam,phone)');
    expect(chain.or).toHaveBeenCalledWith('room_id.not.is.null,status.eq.active');
  });

  it('only explicitly purchased extras increase capacity', async () => {
    loadBillingPlanMock.mockResolvedValue({ plan: 'pro', extraCameras: 2 });
    expect(await loadCameraPlanAccess(client(3).sb, 'org')).toMatchObject({
      allowed: true,
      capacity: 3,
    });
  });

  it('an external downgrade pauses monitoring until excess cameras are disconnected', async () => {
    expect(await loadCameraPlanAccess(client(2).sb, 'org')).toMatchObject({
      allowed: false,
      capacity: 1,
    });
  });

  it('fails closed when the allocation count is unavailable', async () => {
    await expect(
      loadCameraPlanAccess(client(null, new Error('DB unavailable')).sb, 'org'),
    ).rejects.toThrow('Camera allowance');
  });
});
