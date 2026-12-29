import { describe, it, expect, afterEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const sweepUngrantedCredit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/reconcile', () => ({ sweepUngrantedCredit }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/stripe/client', () => ({ getStripe: () => ({}) }));

import { POST } from '../route';

const ORIGINAL_SECRET = process.env.CRON_SECRET;
const ORIGINAL_STRIPE = process.env.STRIPE_SECRET_KEY;

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL_SECRET;
  if (ORIGINAL_STRIPE === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = ORIGINAL_STRIPE;
  vi.clearAllMocks();
});

const req = (auth?: string) =>
  new Request('http://test/api/cron/reconcile-ai-credit', {
    method: 'POST',
    ...(auth ? { headers: { authorization: auth } } : {}),
  }) as unknown as NextRequest;

describe('POST /api/cron/reconcile-ai-credit — auth gate', () => {
  it('returns 401 when the bearer token is missing/wrong', async () => {
    process.env.CRON_SECRET = 'secret';
    expect((await POST(req())).status).toBe(401);
    expect((await POST(req('Bearer wrong'))).status).toBe(401);
    // The gate must run BEFORE any sweeping — this endpoint reads Stripe and
    // writes credit grants.
    expect(sweepUngrantedCredit).not.toHaveBeenCalled();
  });

  it('returns 500 when CRON_SECRET is not configured', async () => {
    delete process.env.CRON_SECRET;
    expect((await POST(req('Bearer anything'))).status).toBe(500);
    expect(sweepUngrantedCredit).not.toHaveBeenCalled();
  });

  it('skips cleanly when Stripe is not configured rather than throwing', async () => {
    process.env.CRON_SECRET = 'secret';
    delete process.env.STRIPE_SECRET_KEY;
    const res = await POST(req('Bearer secret'));
    expect(res.status).toBe(200);
    expect(sweepUngrantedCredit).not.toHaveBeenCalled();
  });

  it('runs the sweep and returns its counts on a valid call', async () => {
    process.env.CRON_SECRET = 'secret';
    process.env.STRIPE_SECRET_KEY = 'sk_test';
    sweepUngrantedCredit.mockResolvedValue({
      scanned: 3,
      granted: 1,
      alreadyGranted: 2,
      pending: 0,
      invalid: 0,
      failed: 0,
      truncated: false,
    });
    const res = await POST(req('Bearer secret'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { granted: number } };
    expect(body.data.granted).toBe(1);
    expect(sweepUngrantedCredit).toHaveBeenCalled();
  });
});
