import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '@/tests/helpers/fake-supabase';
import { cableIntelligence, CABLE_NOW, CABLE_RECORD } from '@/tests/fixtures/item-intelligence';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import { describeItemIntelligence } from '@/lib/inventory/item-intelligence-view';
import { itemIntelligenceRead } from '../item-intelligence';
import { runRead, type ActionContext } from '../index';
import { requiresProcurementAccess } from '@/lib/chat/tools/procurement-access';
vi.mock('@/lib/inventory/item-intelligence-load', () => ({ loadItemIntelligenceV1: vi.fn() }));
const load = vi.mocked(loadItemIntelligenceV1);

function context(
  rows = [
    {
      id: CABLE_RECORD.itemId,
      organization_id: cableIntelligence().scope.organizationId,
      removed_at: null,
      display_name: CABLE_RECORD.productName,
      category: 'electronics',
      unit: 'cable',
    },
  ],
) {
  const db = fakeSupabase({ inventory_items: rows });
  const sb = {
    from: (table: 'inventory_items') => {
      const query = (db.sb as ActionContext['sb']).from(table).select('*');
      return Object.assign(query, {
        maybeSingle: async () => {
          const result = await query;
          return { ...result, data: result.data?.[0] ?? null };
        },
      });
    },
  };
  return {
    ...db,
    ctx: {
      sb,
      session: { organizationId: cableIntelligence().scope.organizationId, role: 'staff' },
      origin: 'http://test',
    } as unknown as ActionContext,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  load.mockResolvedValue(cableIntelligence());
});

describe('existing assistant item evidence read', () => {
  it('uses the session RLS client and exact item/window, including for a staff read', async () => {
    const { ctx, queries } = context();
    const answer = cableIntelligence();
    const result = await runRead(itemIntelligenceRead, ctx, {
      itemId: CABLE_RECORD.itemId,
      window: answer.scope.window,
    });
    expect(load).toHaveBeenCalledWith(
      ctx.sb,
      ctx.session.organizationId,
      expect.objectContaining({
        itemId: CABLE_RECORD.itemId,
        includePurchases: true,
        window: answer.scope.window,
      }),
    );
    expect(queries[0]?.calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', ctx.session.organizationId],
        ['eq', 'id', CABLE_RECORD.itemId],
        ['is', 'removed_at', null],
      ]),
    );
    expect(result).toMatchObject({
      kind: 'read',
      data: {
        answer,
        explanation: describeItemIntelligence(answer, (n) => (n === 1 ? 'cable' : 'cables')),
      },
    });
    expect(JSON.stringify(result)).not.toContain('document_body');
    expect(requiresProcurementAccess('item-intelligence')).toBe(true);
    expect(requiresProcurementAccess('should-i-buy')).toBe(true);
  });
  it.each([
    { itemId: 'select * from secrets' },
    { itemId: CABLE_RECORD.itemId, organizationId: CABLE_RECORD.buildingId },
    {
      itemId: CABLE_RECORD.itemId,
      window: { start: '2026-11-01', end: '2026-10-01', timezone: 'UTC' },
    },
    {
      itemId: CABLE_RECORD.itemId,
      window: { start: '2026-10-01', end: '2026-11-01', timezone: 'invented' },
    },
  ])('rejects ungrounded or arbitrary scope input before any read', async (bad) => {
    const { ctx, queries } = context();
    await expect(runRead(itemIntelligenceRead, ctx, bad)).rejects.toMatchObject({
      category: 'invalid input',
    });
    expect(queries).toHaveLength(0);
    expect(load).not.toHaveBeenCalled();
  });
  it('does not read evidence for foreign, removed or missing items', async () => {
    const { ctx } = context([
      {
        id: CABLE_RECORD.itemId,
        organization_id: CABLE_RECORD.productKey,
        removed_at: null,
        display_name: 'Foreign',
        category: 'electronics',
        unit: 'cable',
      },
    ]);
    await expect(
      runRead(itemIntelligenceRead, ctx, { itemId: CABLE_RECORD.itemId }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(load).not.toHaveBeenCalled();
  });
  it('holds unresolved identity and never substitutes an empty spend report', async () => {
    load.mockResolvedValue(null);
    const result = await runRead(itemIntelligenceRead, context().ctx, {
      itemId: CABLE_RECORD.itemId,
    });
    expect(result).toMatchObject({
      kind: 'read',
      data: { status: 'identity_unresolved' },
      resultCount: 0,
    });
    load.mockRejectedValue(new Error('source unavailable'));
    await expect(
      runRead(itemIntelligenceRead, context().ctx, { itemId: CABLE_RECORD.itemId }),
    ).rejects.toThrow('source unavailable');
  });
  it('carries restricted and stale evidence exactly, not precise-looking substitutes', async () => {
    const answer = cableIntelligence();
    answer.purchase = {
      ...answer.purchase,
      status: 'restricted',
      spend: null,
      quantity: null,
      lastPrice: null,
      coverage: null,
    };
    answer.quality.stale = true;
    answer.reorder = {
      ...answer.reorder,
      orderBy: null,
      nextAction: 'verify_count',
      action: 'verify',
    };
    answer.stock.onHand = null;
    load.mockResolvedValue(answer);
    expect(
      await runRead(itemIntelligenceRead, context().ctx, { itemId: CABLE_RECORD.itemId }),
    ).toMatchObject({
      kind: 'read',
      data: { answer, explanation: { when: null, headline: 'Verify the count before planning' } },
    });
    expect(answer.scope.asOf).toBe(CABLE_NOW);
  });
});
