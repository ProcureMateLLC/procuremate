import { describe, expect, it } from 'vitest';
import { qualifyStockAuthority } from '../stock-authority-snapshot';
import { loadStockAuthoritySnapshots } from '../stock-authority-snapshot-load';
import { buildItemIntelligenceV1 } from '../item-intelligence';
import { fakeSupabase } from '../../../tests/helpers/fake-supabase';
import { stockAuthorityFixture } from '../../../tests/fixtures/stock-authority';
import {
  CABLE_NOW,
  CABLE_RECORD,
  cableIntelligence,
  cablePlan,
} from '../../../tests/fixtures/item-intelligence';
import { SPEND_ORG } from '../../../tests/fixtures/spend-metrics';

const row = stockAuthorityFixture();
describe('committed stock authority', () => {
  it('keeps unavailable reads separate from a successful unmanaged read', () => {
    expect(qualifyStockAuthority([CABLE_RECORD], null, CABLE_NOW)).toMatchObject({
      status: 'unavailable',
      needsVerification: true,
    });
    expect(qualifyStockAuthority([CABLE_RECORD], new Map(), CABLE_NOW)).toMatchObject({
      status: 'not_managed',
      needsVerification: false,
      sourceSync: null,
    });
  });
  it.each([
    { state: 'paused' },
    { state: 'shadow' },
    { connection_status: 'disconnected' },
    { source_authorized: false },
    { mapping_current: false },
    { has_pending: true },
    { has_review: true },
    { last_error_code: 'provider_unavailable' },
    { last_success_at: null },
    { anchor_at: null },
    { anchor_evidence: null },
    { anchor_quantity: null },
    { anchor_at: '2027-01-01T00:00:00Z' },
    { last_success_at: '2027-01-01T00:00:00Z' },
    { product_id: row.room_id },
    { room_id: row.product_id },
    { quantity: 19 },
  ] as const)('withholds count precision for %j', (change) => {
    const snapshots = new Map([[row.id, { ...row, ...change }]]);
    const authority = qualifyStockAuthority([CABLE_RECORD], snapshots, CABLE_NOW);
    expect(authority).toMatchObject({
      status: 'partial',
      needsVerification: true,
      sourceSync: null,
    });
    expect(authority.items[0]?.reasons.length).toBeGreaterThan(0);
    const result = buildItemIntelligenceV1({
      scope: cableIntelligence().scope,
      records: [CABLE_RECORD],
      plan: cablePlan(),
      move: false,
      incoming: [],
      purchase: { status: 'not_requested', metrics: null, facts: [] },
      lastVerified: null,
      countHealth: 'verified_read',
      authorities: snapshots,
    });
    expect(result.stock.onHand).toBeNull();
    expect(result.stock.recordedByItem[0]?.onHand).toBe(20);
    expect(result.reorder).toMatchObject({
      nextAction: 'verify_count',
      orderBy: null,
      units: null,
      orderReady: false,
    });
  });
  it('publishes actual authority while retaining independent missing coverage and offer gates', () => {
    const result = buildItemIntelligenceV1({
      scope: cableIntelligence().scope,
      records: [CABLE_RECORD],
      plan: cablePlan(),
      move: false,
      incoming: [],
      purchase: { status: 'not_requested', metrics: null, facts: [] },
      lastVerified: { at: row.anchor_at!, evidenceIds: [row.anchor_evidence!] },
      countHealth: 'verified_read',
      authorities: new Map([[row.id, row]]),
    });
    expect(result.stock.authorityStatus).toBe('available');
    expect(result.stock.authority?.items[0]).toMatchObject({
      mode: 'movement_derived',
      quantity: 20,
      revision: 1,
    });
    expect(result.provenance.sourceSync).toBe(row.last_success_at);
    expect(result.provenance.effectiveThrough).toBeNull();
    expect(result.reorder).toMatchObject({ units: 40, orderReady: false });
    expect(result.quality.missing).toContain('offer_contract');
    expect(result.quality.missing).not.toContain('stock_authority');
  });
  it('scopes reads and rejects a failed schema read instead of declaring no managed stock', async () => {
    const { sb, queries } = fakeSupabase({
      stock_authority_health_v1: [row, { ...row, organization_id: row.connection_id }],
    });
    expect(await loadStockAuthoritySnapshots(sb, SPEND_ORG, [row.id])).toEqual(
      new Map([[row.id, row]]),
    );
    expect(queries[0]?.calls).toContainEqual(['eq', 'organization_id', SPEND_ORG]);
    expect(queries[0]?.calls).toContainEqual(['in', 'id', [row.id]]);
    const failed = fakeSupabase({}, { failTable: 'stock_authority_health_v1' });
    await expect(loadStockAuthoritySnapshots(failed.sb, SPEND_ORG, [row.id])).rejects.toThrow(
      'unavailable',
    );
    const malformed = fakeSupabase({ stock_authority_health_v1: [{ ...row, quantity: null }] });
    await expect(loadStockAuthoritySnapshots(malformed.sb, SPEND_ORG, [row.id])).rejects.toThrow();
  });
});
