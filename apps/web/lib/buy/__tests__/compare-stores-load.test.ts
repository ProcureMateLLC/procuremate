import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { VendorOffer } from '@/lib/pricing/vendor-offers-load';
import type { RetailerConnection } from '@/lib/ordering/connections-load';

vi.mock('@/lib/pricing/vendor-offers-load', () => ({ loadVendorOffers: vi.fn() }));
vi.mock('@/lib/ordering/connections-load', () => ({ loadConnections: vi.fn() }));
vi.mock('@/lib/ordering/config', () => ({
  orderingEnabled: vi.fn(),
  zincApiKey: () => 'zn_test_key',
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(), rateLimiters: { ai: {} } }));
vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit: vi.fn() }));
vi.mock('@/lib/ordering/providers/zinc/catalog', () => ({ getZincProductOffers: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import { loadVendorOffers } from '@/lib/pricing/vendor-offers-load';
import { loadConnections } from '@/lib/ordering/connections-load';
import { orderingEnabled } from '@/lib/ordering/config';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import { getZincProductOffers } from '@/lib/ordering/providers/zinc/catalog';
import { logger } from '@/lib/logger';
import { loadStoreComparison, type StoreComparisonRequest } from '../compare-stores-load';

const sb = {} as SupabaseClient<Database>;
const ASIN = 'B07JGBW826';
const AMAZON_URL = `https://www.amazon.com/dp/${ASIN}`;
const NOW = '2026-09-23T12:00:00.000Z';

const offer = (over: Partial<VendorOffer> = {}): VendorOffer => ({
  vendorId: 'v-amazon',
  vendorName: 'Amazon',
  unitPrice: 9,
  shipping: 0,
  packSize: 10,
  landedUnit: 0.9,
  trustScore: 50,
  isDefault: false,
  quotedAt: '2026-09-20T00:00:00.000Z',
  sourceUrl: AMAZON_URL,
  verifyBeforeOrdering: false,
  ...over,
});

const connection = (
  retailer: RetailerConnection['retailer'],
  status: RetailerConnection['status'] = 'active',
): RetailerConnection => ({
  id: `c-${retailer}`,
  provider: 'zinc',
  retailer,
  status,
  lastVerifiedAt: null,
});

const request = (over: Partial<StoreComparisonRequest> = {}): StoreComparisonRequest => ({
  organizationId: 'org-1',
  itemId: 'item-1',
  viewer: { userId: 'user-1', role: 'owner' },
  now: NOW,
  ...over,
});

const liveAnswer = {
  available: true as const,
  priceCents: 1299,
  deliveryCents: 0,
  arrivalDays: 20,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadVendorOffers).mockResolvedValue([offer()]);
  vi.mocked(orderingEnabled).mockReturnValue(true);
  vi.mocked(loadConnections).mockResolvedValue([connection('amazon')]);
  vi.mocked(checkRateLimit).mockResolvedValue(null);
  vi.mocked(hasAiCredit).mockResolvedValue(true);
  vi.mocked(getZincProductOffers).mockResolvedValue(liveAnswer);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('loadStoreComparison', () => {
  it('reads the stored quotes for the item', async () => {
    await loadStoreComparison(sb, request());
    expect(loadVendorOffers).toHaveBeenCalledWith(sb, 'org-1', 'item-1');
  });

  it('asks Zinc for a connected store’s live price when an owner opens it', async () => {
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).toHaveBeenCalledTimes(1);
    expect(getZincProductOffers).toHaveBeenCalledWith(
      ASIN,
      'amazon',
      { apiKey: 'zn_test_key' },
      { orgId: 'org-1' },
    );
    expect(checkRateLimit).toHaveBeenCalledWith(rateLimiters.ai, 'user-1');
    expect(hasAiCredit).toHaveBeenCalledWith('org-1');
    expect(rows[0]).toMatchObject({ source: 'live', orderable: true, packPrice: 12.99 });
  });

  it('gives staff the stored quotes without spending credit', async () => {
    const { rows } = await loadStoreComparison(
      sb,
      request({ viewer: { userId: 'user-1', role: 'staff' } }),
    );
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(hasAiCredit).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ source: 'stored', orderable: true });
  });

  it('keeps an explicit stored-only read free of provider and credit operations even for an owner', async () => {
    const { rows } = await loadStoreComparison(sb, request({ storedOnly: true }));
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(hasAiCredit).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ source: 'stored' });
  });

  it('reads no connections and orders nothing while ordering is not configured', async () => {
    vi.mocked(orderingEnabled).mockReturnValue(false);
    const { rows } = await loadStoreComparison(sb, request());
    expect(loadConnections).not.toHaveBeenCalled();
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orderable: false, source: 'stored' });
  });

  it('checks nothing and calls no one when no offer is on a connected store', async () => {
    vi.mocked(loadConnections).mockResolvedValue([]);
    const { rows } = await loadStoreComparison(sb, request());
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(hasAiCredit).not.toHaveBeenCalled();
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ source: 'stored', orderable: false });
  });

  it('ignores a connection that is not active', async () => {
    vi.mocked(loadConnections).mockResolvedValue([connection('amazon', 'needs_reauth')]);
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(rows[0]!.orderable).toBe(false);
  });

  it('never calls Zinc for a connected store it cannot price', async () => {
    vi.mocked(loadVendorOffers).mockResolvedValue([
      offer({ sourceUrl: 'https://www.homedepot.com/p/gel/312345678' }),
    ]);
    vi.mocked(loadConnections).mockResolvedValue([connection('homedepot')]);
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ source: 'stored', orderable: true, retailer: 'homedepot' });
  });

  it('asks once, and shows one row, for two vendors on the same product page', async () => {
    vi.mocked(loadVendorOffers).mockResolvedValue([
      offer({ vendorId: 'v1', vendorName: 'Amazon' }),
      offer({ vendorId: 'v2', vendorName: 'amazon.com', sourceUrl: `${AMAZON_URL}?th=1` }),
    ]);
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it('falls back to the stored quotes when the AI limiter refuses', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue(new Response(null, { status: 503 }) as never);
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(hasAiCredit).not.toHaveBeenCalled();
    expect(rows[0]!.source).toBe('stored');
  });

  it('falls back to the stored quotes when the AI credit has run out', async () => {
    vi.mocked(hasAiCredit).mockResolvedValue(false);
    const { rows } = await loadStoreComparison(sb, request());
    expect(getZincProductOffers).not.toHaveBeenCalled();
    expect(rows[0]!.source).toBe('stored');
  });

  it('falls back to the stored quote and says so once when Zinc fails', async () => {
    vi.mocked(getZincProductOffers).mockRejectedValue(new Error('zinc down'));
    const { rows } = await loadStoreComparison(sb, request());
    expect(rows[0]).toMatchObject({
      source: 'stored',
      available: null,
      meta: 'Price from 3 days ago',
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('compare stores: live store check missed', {
      organizationId: 'org-1',
      missed: 1,
      of: 1,
    });
  });

  it('keeps the stored quote, without a warning, when Zinc had nothing to say', async () => {
    vi.mocked(getZincProductOffers).mockResolvedValue(null);
    const { rows } = await loadStoreComparison(sb, request());
    expect(rows[0]).toMatchObject({ source: 'stored', available: null });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stops waiting for Zinc after 15 seconds and shows the stored quotes', async () => {
    vi.useFakeTimers();
    // A call Zinc never answers.
    vi.mocked(getZincProductOffers).mockReturnValue(new Promise(() => undefined));
    const pending = loadStoreComparison(sb, request());
    await vi.advanceTimersByTimeAsync(15_000);
    const { rows } = await pending;
    expect(rows[0]!.source).toBe('stored');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer when Zinc answers in time', async () => {
    vi.useFakeTimers();
    await loadStoreComparison(sb, request());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dates each stored quote against the clock it is given', async () => {
    vi.mocked(loadConnections).mockResolvedValue([]);
    const { rows, notes } = await loadStoreComparison(sb, request());
    expect(rows[0]!.meta).toBe('Price from 3 days ago');
    expect(notes).toContain(
      'Listed prices are estimates. Verify the pack size, tax, fees and delivery for your quantity before choosing a store; the lowest delivered total is not verified.',
    );
  });

  it('marks a live arrival after the stock runs out as too late, and says what that means', async () => {
    const daysOfStockLeft = vi.fn(() => Promise.resolve(5));
    const { rows, notes } = await loadStoreComparison(sb, request({ daysOfStockLeft }));
    expect(daysOfStockLeft).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ source: 'live', arrivalDays: 20, tooLate: true });
    expect(notes).toContain('“Too late” means it would arrive after you are expected to run out.');
  });

  it('reads the days of stock left only when a live price says when it arrives', async () => {
    const daysOfStockLeft = vi.fn(() => Promise.resolve(5));
    // Stored quotes only: nothing has an arrival, so nothing can be too late.
    await loadStoreComparison(
      sb,
      request({ viewer: { userId: 'user-1', role: 'staff' }, daysOfStockLeft }),
    );
    // A live price with no delivery days.
    vi.mocked(getZincProductOffers).mockResolvedValue({ ...liveAnswer, arrivalDays: null });
    const { rows } = await loadStoreComparison(sb, request({ daysOfStockLeft }));
    expect(daysOfStockLeft).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ source: 'live', tooLate: false });
  });

  it('marks nothing too late when the caller has no days of stock left to give', async () => {
    const { rows } = await loadStoreComparison(sb, request());
    expect(rows[0]).toMatchObject({ source: 'live', arrivalDays: 20, tooLate: false });
  });
});
