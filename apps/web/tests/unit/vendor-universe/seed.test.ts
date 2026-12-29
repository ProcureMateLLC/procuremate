import { describe, it, expect, vi } from 'vitest';
import { deriveVendorUniverseConfig, runVendorDiscoveryAndSeed } from '@/lib/vendor-universe/seed';
import { discoverVendorUniverse } from '@/lib/vendor-universe/research-agent';

vi.mock('@/lib/vendor-universe/research-agent', () => ({ discoverVendorUniverse: vi.fn() }));

it('discovers and stores vendors for Starter while preserving deduplication and organization scope', async () => {
  const result = {
    tier1: [
      {
        name: 'Existing Vendor',
        website: null,
        tier: 1 as const,
        reason: '',
        verify_before_ordering: false,
        estimated_lead_days: 2,
        notes: null,
      },
    ],
    tier2: [
      {
        name: 'New Vendor',
        website: 'https://vendor.example',
        tier: 2 as const,
        reason: 'Local supplier',
        verify_before_ordering: true,
        estimated_lead_days: 3,
        notes: null,
      },
    ],
    tier3: [],
    searchUsed: true,
    modelUsed: 'test-model',
  };
  vi.mocked(discoverVendorUniverse).mockResolvedValueOnce(result);
  const seed = deriveVendorUniverseConfig('starter-org', { vertical: 'food_bank' });
  const insert = vi.fn().mockResolvedValue({ error: null });
  const eq = vi.fn().mockResolvedValue({ data: [{ name: 'existing vendor' }] });
  const from = vi.fn(() => ({ select: () => ({ eq }), insert }));
  const sb = { from } as never;
  expect(await runVendorDiscoveryAndSeed(sb, seed, 'food_bank')).toEqual({
    result,
    inserted: 1,
    skipped: 1,
  });
  expect(discoverVendorUniverse).toHaveBeenCalledWith(
    expect.objectContaining({ vertical: 'food_bank', what_they_buy: seed.what_they_buy }),
    { orgId: 'starter-org', sb },
  );
  expect(eq).toHaveBeenCalledWith('organization_id', 'starter-org');
  expect(insert).toHaveBeenCalledWith([
    expect.objectContaining({
      organization_id: 'starter-org',
      name: 'New Vendor',
      verify_before_ordering: true,
    }),
  ]);
});

describe('deriveVendorUniverseConfig', () => {
  it('uses primary_location when present', () => {
    const seed = deriveVendorUniverseConfig('org-1', {
      vertical: 'homeless_shelter',
      primary_location: 'Chicago, IL',
      tax_status: '501(c)(3)',
    });
    expect(seed.locations).toEqual(['Chicago, IL']);
    expect(seed.tax_status).toBe('501(c)(3)');
  });

  it('falls back to United States when primary_location is missing', () => {
    const seed = deriveVendorUniverseConfig('org-2', {
      vertical: 'restaurant',
      primary_location: null,
      tax_status: null,
    });
    expect(seed.locations).toEqual(['United States']);
  });

  it('infers nonprofit org_type for shelters / food banks / nonprofits', () => {
    expect(deriveVendorUniverseConfig('o', { vertical: 'homeless_shelter' }).org_type).toBe(
      'nonprofit',
    );
    expect(deriveVendorUniverseConfig('o', { vertical: 'food_bank' }).org_type).toBe('nonprofit');
    expect(deriveVendorUniverseConfig('o', { vertical: 'nonprofit' }).org_type).toBe('nonprofit');
  });

  it('infers small business for commercial verticals', () => {
    expect(deriveVendorUniverseConfig('o', { vertical: 'restaurant' }).org_type).toBe(
      'small business',
    );
    expect(deriveVendorUniverseConfig('o', { vertical: 'pharmacy' }).org_type).toBe(
      'small business',
    );
  });

  it('seeds what_they_buy from the vertical inventory categories', () => {
    const seed = deriveVendorUniverseConfig('o', { vertical: 'homeless_shelter' });
    expect(seed.what_they_buy.length).toBeGreaterThan(0);
    expect(seed.what_they_buy).toContain('Hygiene');
  });

  it('trims whitespace and treats empty primary_location as missing', () => {
    const seed = deriveVendorUniverseConfig('o', {
      vertical: 'pharmacy',
      primary_location: '   ',
    });
    expect(seed.locations).toEqual(['United States']);
  });
});
