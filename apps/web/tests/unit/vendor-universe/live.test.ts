// @vitest-environment node
/**
 * Live integration test — calls real Claude API (costs credits).
 * Run: npm --workspace @procuremate/web run test -- tests/unit/vendor-universe/live.test.ts --reporter=verbose
 *
 * Uses claude-sonnet-4-6 (no web search) to stay under Opus rate limits.
 * The no-search fallback is exercised by injecting a model override via env.
 */
import { describe, it, expect } from 'vitest';
import { discoverVendorUniverse } from '@/lib/vendor-universe/research-agent';

const PROFILE = {
  vertical: 'homeless_shelter' as const,
  locations: ['Chicago, IL'],
  what_they_buy: ['hygiene products', 'canned food', 'cleaning supplies', 'blankets'],
  org_type: 'nonprofit',
  tax_status: '501(c)(3)',
};

const hasCredits = Boolean(process.env.ANTHROPIC_API_KEY);
describe.skipIf(!hasCredits)('vendor universe — live Claude call', () => {
  it('discovers vendors across all three tiers (no-search path)', async () => {
    const result = await discoverVendorUniverse(PROFILE, { orgId: 'org-test' });

    console.log('\n── META ──────────────────────────────────────');
    console.log(`Model:        ${result.modelUsed}`);
    console.log(`Search used:  ${result.searchUsed}`);
    console.log(`Total found:  ${result.tier1.length + result.tier2.length + result.tier3.length}`);

    console.log('\n── TIER 1 — National distributors ───────────');
    result.tier1.forEach((v) =>
      console.log(`  ${v.name}\n    ${v.website ?? 'no website'}\n    ${v.reason}\n`),
    );

    console.log('\n── TIER 2 — Regional / specialist ───────────');
    result.tier2.forEach((v) =>
      console.log(`  ${v.name}\n    ${v.website ?? 'no website'}\n    ${v.reason}\n`),
    );

    console.log('\n── TIER 3 — Marketplaces / wildcards ────────');
    result.tier3.forEach((v) =>
      console.log(`  ${v.name}\n    ${v.website ?? 'no website'}\n    ${v.reason}\n`),
    );

    expect(result.tier1.length).toBeGreaterThan(0);
    expect(result.tier2.length).toBeGreaterThan(0);
    expect(result.tier3.length).toBeGreaterThan(0);

    // Tier 3 must always require verification
    result.tier3.forEach((v) => expect(v.verify_before_ordering).toBe(true));

    // Tier 1 names should not repeat in tier 2
    const tier1Names = new Set(result.tier1.map((v) => v.name.toLowerCase()));
    result.tier2.forEach((v) => expect(tier1Names.has(v.name.toLowerCase())).toBe(false));
  }, 180_000);
});
