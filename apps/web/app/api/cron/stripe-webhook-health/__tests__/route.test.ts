import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ config: vi.fn(), delivery: vi.fn() }));
vi.mock('@/lib/stripe/config-health', () => ({ checkStripeConfig: h.config }));
vi.mock('@/lib/stripe/webhook-health', () => ({ checkStripeWebhookHealth: h.delivery }));
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({}),
  STRIPE_PRICES: {
    starter: () => 'price_starter',
    pro: () => 'price_pro',
    camera: () => 'price_camera',
  },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ NEXT_PUBLIC_APP_URL: 'https://app.example.com' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

import { POST } from '../route';

function request(authorized = true) {
  return new NextRequest('https://app.example.com/api/cron/stripe-webhook-health', {
    method: 'POST',
    headers: authorized ? { authorization: 'Bearer secret' } : {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CRON_SECRET', 'secret');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_not_used');
  h.config.mockResolvedValue([]);
  h.delivery.mockResolvedValue({ total: 0, recorded: 0, missing: 0, sampleMissing: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/cron/stripe-webhook-health', () => {
  it('returns 401 when the bearer token is missing', async () => {
    expect((await POST(request(false))).status).toBe(401);
    expect(h.config).not.toHaveBeenCalled();
  });

  it('returns 500 when CRON_SECRET is not configured', async () => {
    vi.stubEnv('CRON_SECRET', '');
    expect((await POST(request())).status).toBe(500);
  });

  it('checks Starter, Pro, and camera prices and returns success for a valid catalog', async () => {
    expect((await POST(request())).status).toBe(200);
    expect(h.config).toHaveBeenCalledWith(
      {},
      {
        webhookUrl: 'https://app.example.com/api/stripe/webhook',
        starterPriceId: 'price_starter',
        proPriceId: 'price_pro',
        cameraPriceId: 'price_camera',
      },
    );
  });

  it('fails the monitored run when the catalog could charge the wrong amount', async () => {
    h.config.mockResolvedValue([{ code: 'price_billing_mismatch', message: 'Wrong Pro amount' }]);
    await expect(POST(request())).rejects.toThrow(
      'billing configuration does not match the plan catalog',
    );
    expect(h.delivery).toHaveBeenCalledOnce();
  });

  it('still runs both checks when one layer fails', async () => {
    h.delivery.mockRejectedValue(new Error('delivery check unavailable'));
    await expect(POST(request())).rejects.toThrow('a check layer failed');
    expect(h.config).toHaveBeenCalledOnce();
  });
});
