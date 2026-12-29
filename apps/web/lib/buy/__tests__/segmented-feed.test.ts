import { describe, expect, it } from 'vitest';
import { buildSegmentedFeed, discoveryPage, type DiscoveryContext } from '../segmented-feed';
import type { CoPurchaseSuggestion } from '../co-purchase';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const now = '2026-10-26T10:00:00Z';
const context = (): DiscoveryContext => ({
  organizationId: id(1),
  snapshotId: id(2),
  sourceVersion: 'explicit-P23-test-fixture',
  expiresAt: '2026-10-26T10:05:00Z',
  products: Array.from({ length: 10 }, (_, i) => ({
    productId: id(i + 10),
    displayName: 'Exact variant ' + i,
    category: null,
    inventoryItemId: null,
    identityEvidenceId: 'fixture-identity-' + i,
    compatibilityEvidenceId: 'fixture-compatibility-' + i,
    eligible: true,
  })),
  related: Array.from({ length: 8 }, (_, i) => ({
    productId: id(i + 10),
    approvalId: id(50),
    relationship: 'complement',
    explanation: 'Curated fixture complement, not a replacement.',
  })),
  curatedIndustry: [{ productId: id(19), approvalId: id(51) }],
});
describe('P26 presentation contract', () => {
  it('orders segments, preserves exact identity, deduplicates priorities and labels curated evidence', () => {
    const result = buildSegmentedFeed({
      context: context(),
      organizationId: id(1),
      vertical: 'hardware',
      now,
      alreadyPresentedProductIds: [id(10)],
      hiddenProductIds: [id(11)],
      team: [],
      teamWindow: { start: '2026-07-01', end: '2026-10-01' },
      industry: null,
      seedIds: [],
    });
    expect(result.sections.map((s) => s.id)).toEqual(['related', 'industry']);
    expect(result.sections[0]?.items.map((i) => i.productId)).toEqual(
      [12, 13, 14, 15, 16, 17].map(id),
    );
    expect(result.sections[1]?.items[0]?.label).toBe('Curated for Hardware Store');
    expect(result.sections[0]?.items[0]).not.toHaveProperty('price');
  });
  it('paginates one frozen section and rejects stale cursors', () => {
    const result = buildSegmentedFeed({
      context: context(),
      organizationId: id(1),
      vertical: 'other',
      now,
      team: [],
      teamWindow: { start: '2026-07-01', end: '2026-10-01' },
      industry: null,
      seedIds: [],
    });
    const section = result.sections[0]!,
      first = discoveryPage(section, null, 3),
      next = discoveryPage(section, first.next, 3);
    expect([...first.items, ...next.items].map((i) => i.productId)).toEqual(
      [10, 11, 12, 13, 14, 15].map(id),
    );
    expect(() => discoveryPage({ ...section, version: 'changed' }, first.next, 3)).toThrow(
      'changed',
    );
  });
  it('uses actual P24 explanations and purchase evidence without relabeling curated content as behavior', () => {
    const team: CoPurchaseSuggestion = {
      productId: id(18),
      seedId: id(7),
      diversityKey: 'fixture',
      compatibilityEvidenceId: 'fixture',
      counts: { baskets: 10, seed: 5, candidate: 4, together: 3 },
      support: { numerator: '3', denominator: '10' },
      confidence: { numerator: '3', denominator: '5' },
      lift: { numerator: '3', denominator: '2' },
      explanation:
        'Your team bought these exact products together in 3 of 5 eligible mapped purchases.',
      evidencePurchaseIds: [id(70)],
      rankingVersion: 'procurement-association-v1',
      policyVersion: 'fixture-policy',
    };
    const result = buildSegmentedFeed({
      context: context(),
      organizationId: id(1),
      vertical: 'other',
      now,
      team: [team],
      teamWindow: { start: '2026-07-01', end: '2026-10-01' },
      industry: null,
      seedIds: [id(7)],
    });
    expect(result.sections.map((s) => s.id)).toEqual(['related', 'team', 'industry']);
    const item = result.sections[1]!.items[0]!;
    expect(item.explanation).toBe(team.explanation);
    expect(item.confirmedPurchaseId).toBe(id(70));
    const url = new URL(item.evidenceHref!, 'https://test');
    expect(url.searchParams.get('product')).toBe(id(18));
    expect(url.searchParams.get('end')).toBe('2026-09-30');
    expect(result.sections[2]!.items[0]!.label).toContain('Curated');
    const release = {
      releaseId: id(80),
      policyVersion: 'procurement-cohort-local-v1' as const,
      quarter: '2026-Q3',
      vertical: 'other' as const,
      expiresAt: '2026-10-26T10:02:00Z',
      items: [{ productIds: [id(19)], reason: 'eligible_industry_procurement' as const }],
    };
    const behavioral = buildSegmentedFeed({
      context: context(),
      organizationId: id(1),
      vertical: 'other',
      now,
      team: [team],
      teamWindow: { start: '2026-07-01', end: '2026-10-01' },
      industry: release,
      seedIds: [id(7)],
    });
    expect(behavioral.sections[2]!.items).toHaveLength(1);
    expect(behavioral.sections[2]!.items[0]!.label).toBe('Eligible industry procurement');
    expect(behavioral.sections[2]!.expiresAt).toBe(release.expiresAt);
  });
  it('omits unknown, restricted, stale and empty contexts and refuses foreign identity', () => {
    const base = {
      context: context(),
      organizationId: id(1),
      vertical: 'other' as const,
      now,
      team: [],
      teamWindow: { start: '2026-07-01', end: '2026-10-01' },
      industry: null,
      seedIds: [],
    };
    const restricted = context();
    restricted.products.forEach((p) => {
      p.eligible = false;
    });
    expect(buildSegmentedFeed({ ...base, context: restricted }).sections).toEqual([]);
    expect(buildSegmentedFeed({ ...base, now: '2026-10-26T11:00:00Z' }).sections).toEqual([]);
    expect(
      buildSegmentedFeed({ ...base, context: { ...context(), products: [] } }).sections,
    ).toEqual([]);
    expect(() => buildSegmentedFeed({ ...base, organizationId: id(99) })).toThrow('tenant');
    expect(() =>
      buildSegmentedFeed({
        ...base,
        context: { ...context(), products: [context().products[0]!, context().products[0]!] },
      }),
    ).toThrow('identity');
  });
});
