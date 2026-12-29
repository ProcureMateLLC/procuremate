import { describe, expect, it, vi } from 'vitest';
import { ProviderRejectedError, ProviderTransientError } from '@/lib/ordering/provider';
import { zincRequest } from '@/lib/ordering/providers/zinc/client';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/ordering/providers/zinc/client', () => ({ zincRequest: vi.fn() }));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: vi.fn() }));

import { loadVerifiedOffers } from '../verified-offer-load';

const meter = { orgId: 'org-1', sb: {} } as never;
const ctx = { apiKey: 'test' };
const context = {
  organizationId: 'org-1',
  productId: 'canon-1',
  destinationId: 'building-1',
  listing: {
    retailer: 'amazon' as const,
    productId: 'B0B5Y7KCS8',
    url: 'https://www.amazon.com/dp/B0B5Y7KCS8',
  },
};
const now = () => new Date('2026-10-26T12:00:00.000Z');

describe('loadVerifiedOffers', () => {
  it('reports rejected provider evidence separately from a genuine zero-offer response', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      timestamp: now().getTime() / 1000,
      offers: [{ price: 899, condition: 'unrecognized', available: true }],
    });
    const result = await loadVerifiedOffers(context, ctx, meter, { now });
    expect(result).toMatchObject({
      outcome: { state: 'rejected', code: 'invalid_offers' },
      offers: [],
      rejected: [{ reason: 'unknown_condition' }],
    });
  });

  it('preserves the actual retrieval time of a cached provider quote through the real catalog reader', async () => {
    const retrievedAt = '2026-10-25T12:00:00.000Z';
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      timestamp: Date.parse(retrievedAt) / 1000,
      offers: [{ price: 899, condition: 'new', available: true }],
    });
    const res = await loadVerifiedOffers(context, ctx, meter, { now });
    expect(res.offers[0]?.source.observedAt).toBe(retrievedAt);
    expect(res.offers[0]?.expiresAt).toBe('2026-10-25T13:00:00.000Z');
  });

  it('does not report an unfinished provider response as a genuine empty offer list', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'processing' });
    const res = await loadVerifiedOffers(context, ctx, meter, { now });
    expect(res).toMatchObject({ outcome: { state: 'temporarily_unavailable' }, offers: [] });
  });

  it('returns verified offers when Zinc lists sellers', async () => {
    const fetchOffers = vi.fn().mockResolvedValue({
      status: 'completed',
      timestamp: now().getTime() / 1000,
      offers: [{ price: 899, condition: 'new', available: true, seller: { first_party: true } }],
    });
    const res = await loadVerifiedOffers(context, ctx, meter, { fetchOffers, now });
    expect(res.outcome).toEqual({ state: 'ok' });
    expect(res.offers).toHaveLength(1);
    expect(fetchOffers).toHaveBeenCalledWith('B0B5Y7KCS8', 'amazon', ctx, meter);
  });

  it('does not spend a call on a store whose sellers Zinc cannot list', async () => {
    const fetchOffers = vi.fn();
    const res = await loadVerifiedOffers(
      {
        ...context,
        listing: {
          retailer: 'homedepot',
          productId: '12345',
          url: 'https://www.homedepot.com/p/12345',
        },
      },
      ctx,
      meter,
      { fetchOffers, now },
    );
    expect(res.outcome.state).toBe('not_offered');
    expect(fetchOffers).not.toHaveBeenCalled();
  });

  it('says "no offers" only when Zinc answered with none', async () => {
    const res = await loadVerifiedOffers(context, ctx, meter, {
      fetchOffers: vi.fn().mockResolvedValue({ status: 'completed', offers: [] }),
      now,
    });
    expect(res).toEqual({ outcome: { state: 'no_offers' }, offers: [], rejected: [] });
  });

  it('refuses absent or incomplete lists instead of claiming no matches', async () => {
    for (const reply of [null, {}, { status: 'completed', offers: null }]) {
      const res = await loadVerifiedOffers(context, ctx, meter, {
        fetchOffers: vi.fn().mockResolvedValue(reply),
        now,
      });
      expect(res).toMatchObject({
        outcome: { state: 'rejected', code: 'invalid_response' },
        offers: [],
      });
    }
  });

  it('refuses unknown, fractional, invalid and future retrieval times without inventing freshness', async () => {
    for (const timestamp of [
      undefined,
      null,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER,
      now().getTime() / 1000 + 1,
    ]) {
      const res = await loadVerifiedOffers(context, ctx, meter, {
        fetchOffers: vi.fn().mockResolvedValue({
          status: 'completed',
          timestamp,
          offers: [{ price: 899, condition: 'new' }],
        }),
        now,
      });
      expect(res).toMatchObject({
        outcome: { state: 'rejected', code: 'invalid_observation_time' },
        offers: [],
      });
    }
  });

  it('P33-A3: rate limits and refusals degrade honestly, never invent an offer', async () => {
    const limited = await loadVerifiedOffers(context, ctx, meter, {
      fetchOffers: vi
        .fn()
        .mockRejectedValue(new ProviderTransientError('zinc', 'Zinc returned 429')),
      now,
    });
    expect(limited).toMatchObject({ outcome: { state: 'temporarily_unavailable' }, offers: [] });

    const unpaid = await loadVerifiedOffers(context, ctx, meter, {
      fetchOffers: vi
        .fn()
        .mockRejectedValue(
          new ProviderRejectedError(
            'zinc',
            'http_402',
            'Insufficient wallet balance for data API call',
          ),
        ),
      now,
    });
    expect(unpaid).toMatchObject({ outcome: { state: 'wallet_empty' }, offers: [] });
  });
});
