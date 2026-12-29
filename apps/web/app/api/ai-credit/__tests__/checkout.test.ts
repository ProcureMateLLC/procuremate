import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  create: vi.fn(),
  ensureCustomer: vi.fn(),
  role: 'owner',
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ checkout: { sessions: { create: h.create } } }),
}));
vi.mock('@/lib/stripe/customer', () => ({ ensureStripeCustomer: h.ensureCustomer }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/url/origin', () => ({ getCanonicalOrigin: () => 'https://app.test' }));
vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(() =>
    Promise.resolve({
      userId: 'u-1',
      organizationId: 'org-1',
      organizationName: 'Acme',
      vertical: 'medical_clinic',
      role: h.role,
      email: 't@t',
    }),
  ),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: vi.fn().mockReturnValue(null) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

import { POST } from '../checkout/route';

function req(amount: unknown) {
  return new Request('http://test/api/ai-credit/checkout', {
    method: 'POST',
    body: JSON.stringify({ amount_micros: amount }),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'owner';
  h.ensureCustomer.mockResolvedValue('cus_1');
  h.create.mockResolvedValue({ url: 'https://checkout.stripe.com/x' });
});

describe('POST /api/ai-credit/checkout', () => {
  it('writes the metadata contract both grant paths read back', async () => {
    // checkout WRITES these keys; the webhook and confirm both READ them.
    // Renaming one here breaks grants in production only.
    const res = await POST(req(25_000_000));
    expect(res.status).toBe(200);
    const params = h.create.mock.calls[0]![0] as {
      mode: string;
      metadata: Record<string, string>;
      line_items: { price_data: { unit_amount: number } }[];
    };
    expect(params.mode).toBe('payment');
    expect(params.metadata).toMatchObject({
      kind: 'ai_credit',
      organization_id: 'org-1',
      amount_micros: '25000000',
    });
    // 25_000_000 micro-dollars = $25.00 = 2500 cents, exactly.
    expect(params.line_items[0]!.price_data.unit_amount).toBe(2_500);
  });

  it('refuses an amount that is not an offered pack, without calling Stripe', async () => {
    // The amount drives a real charge, so it is allowlisted rather than taken
    // from the request.
    for (const bad of [1, 9_999_999, -25_000_000, 'lots', null]) {
      h.create.mockClear();
      const res = await POST(req(bad));
      expect(res.status, `amount ${String(bad)} should be refused`).toBe(422);
      expect(h.create).not.toHaveBeenCalled();
    }
  });

  it('refuses a non-admin', async () => {
    h.role = 'staff';
    const res = await POST(req(10_000_000));
    expect(res.status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('502s rather than returning a broken redirect when Stripe gives no URL', async () => {
    h.create.mockResolvedValue({ url: null });
    const res = await POST(req(10_000_000));
    expect(res.status).toBe(502);
  });
});
