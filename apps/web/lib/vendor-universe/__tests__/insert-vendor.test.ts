import { describe, it, expect } from 'vitest';
import { buildVendorInsert } from '../insert-vendor';

describe('buildVendorInsert', () => {
  it('builds the Mate add-vendor row (tier 2 -> trust 70), filling DB-default columns', () => {
    expect(
      buildVendorInsert({
        organizationId: 'org1',
        createdBy: 'user1',
        name: 'Acme',
        discoveredVia: 'manual',
        website: 'https://acme.test',
        notes: 'note',
        tier: 2,
        verifyBeforeOrdering: false,
        trustScore: 70,
      }),
    ).toEqual({
      organization_id: 'org1',
      created_by: 'user1',
      name: 'Acme',
      website: 'https://acme.test',
      contact_email: null,
      notes: 'note',
      tier: 2,
      trust_score: 70,
      verify_before_ordering: false,
      default_lead_days: 3,
      is_default: false,
      discovered_via: 'manual',
    });
  });

  it('builds the invoice auto-grow row with last_refreshed_at and nulled optionals', () => {
    const row = buildVendorInsert({
      organizationId: 'org1',
      createdBy: 'user1',
      name: 'Costco',
      discoveredVia: 'invoice',
      verifyBeforeOrdering: true,
      trustScore: 60,
      lastRefreshedAt: '2026-06-15T00:00:00.000Z',
    });
    expect(row).toEqual({
      organization_id: 'org1',
      created_by: 'user1',
      name: 'Costco',
      website: null,
      contact_email: null,
      notes: null,
      tier: null,
      trust_score: 60,
      verify_before_ordering: true,
      default_lead_days: 3,
      is_default: false,
      discovered_via: 'invoice',
      last_refreshed_at: '2026-06-15T00:00:00.000Z',
    });
  });

  it('omits last_refreshed_at when not provided', () => {
    const row = buildVendorInsert({
      organizationId: 'o',
      createdBy: 'u',
      name: 'X',
      discoveredVia: 'manual',
      verifyBeforeOrdering: false,
      trustScore: 80,
    });
    expect('last_refreshed_at' in row).toBe(false);
  });
});
