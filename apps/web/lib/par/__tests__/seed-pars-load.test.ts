import { describe, it, expect, vi } from 'vitest';
import { facilityTypeIdFor, seedRecommendedPars } from '../seed-pars-load';

const ORG = 'org-1';

interface StubData {
  org?: { vertical: string | null; vertical_subtype: string | null; daily_volume: number | null };
  inventory_items?: unknown[];
  rooms?: unknown[];
}

/**
 * Per-table stub: organizations answers via maybeSingle, the list tables via the
 * awaited chain, and rpc records the metadata writes. Shapes only — RLS and the
 * RPC's capability gate are the real guards.
 */
function stubSb(data: StubData) {
  const queried: string[] = [];
  const rpc = vi.fn(() => Promise.resolve({ error: null }));

  const from = vi.fn((table: string) => {
    queried.push(table);
    const rows = table === 'inventory_items' ? (data.inventory_items ?? []) : (data.rooms ?? []);
    const result = { data: rows, error: null };
    const chain: Record<string, unknown> = {
      then: (resolve: (r: typeof result) => unknown) => resolve(result),
      maybeSingle: () => Promise.resolve({ data: data.org ?? null, error: null }),
    };
    for (const method of ['select', 'eq', 'is'] as const) {
      chain[method] = vi.fn(() => chain);
    }
    return chain;
  });

  return {
    sb: { from, rpc } as unknown as Parameters<typeof seedRecommendedPars>[0],
    rpc,
    queried,
  };
}

const glovesRow = {
  id: 'i-gloves',
  display_name: 'Exam gloves',
  canonical_item_id: 'c-gloves',
  room_id: 'r-supply',
  quantity_on_hand: 5,
  reorder_point: null,
  reorder_point_source: null,
};

const towelsRow = {
  id: 'i-towels',
  display_name: 'Paper towels',
  canonical_item_id: 'c-towels',
  room_id: null, // unplaced stock — the review line degrades to a null room
  quantity_on_hand: 2,
  reorder_point: 4,
  reorder_point_source: 'recommended',
};

describe('facilityTypeIdFor', () => {
  it('recovers the config id from the stored subtype label', () => {
    expect(facilityTypeIdFor('Nursing home / LTC', null)).toBe('nursing_home_ltc');
  });

  it('maps legacy nursing_home orgs without a subtype, and everything else to other', () => {
    expect(facilityTypeIdFor(null, 'nursing_home')).toBe('nursing_home_ltc');
    expect(facilityTypeIdFor(null, 'food_bank')).toBe('other');
  });
});

describe('seedRecommendedPars (dry-run review payload)', () => {
  it('asks for the one number — with the facility type’s own wording — before planning', async () => {
    const { sb, rpc, queried } = stubSb({
      org: { vertical: 'nursing_home', vertical_subtype: null, daily_volume: null },
    });

    const out = await seedRecommendedPars(sb, ORG, { dryRun: true });

    expect(out.needsVolume).toBe(true);
    expect(out.activityPrompt).toBe('How many residents do you care for?');
    expect(out.lines).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
    // No volume means nothing to plan — the items are never even fetched.
    expect(queried).not.toContain('inventory_items');
  });

  it('joins each planned write to product, room name, current qty and current target', async () => {
    const { sb, rpc } = stubSb({
      org: { vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC', daily_volume: 10 },
      inventory_items: [glovesRow, towelsRow],
      rooms: [{ id: 'r-supply', name: 'Main supply room' }],
    });

    const out = await seedRecommendedPars(sb, ORG, { dryRun: true });

    expect(out.needsVolume).toBe(false);
    expect(out.applied).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
    // One reviewable line per planned write, same order.
    expect(out.lines).toHaveLength(out.planned);

    const gloves = out.lines.find((l) => l.itemRowId === 'i-gloves');
    expect(gloves).toMatchObject({
      productName: 'Exam gloves',
      roomName: 'Main supply room',
      currentQuantity: 5,
      currentReorderPoint: null,
    });
    expect(gloves!.proposedReorderPoint).toBeGreaterThan(0);

    // A previously-recommended row is re-seedable; its unplaced stock shows a
    // null room rather than being dropped from the review.
    const towels = out.lines.find((l) => l.itemRowId === 'i-towels');
    expect(towels).toMatchObject({
      productName: 'Paper towels',
      roomName: null,
      currentQuantity: 2,
      currentReorderPoint: 4,
    });
  });

  it('applies through the metadata RPC with provenance recommended, without review lines', async () => {
    const { sb, rpc, queried } = stubSb({
      org: { vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC', daily_volume: 10 },
      inventory_items: [glovesRow],
      rooms: [{ id: 'r-supply', name: 'Main supply room' }],
    });

    const out = await seedRecommendedPars(sb, ORG);

    expect(out.applied).toBe(out.planned);
    expect(out.lines).toEqual([]);
    expect(rpc).toHaveBeenCalledWith(
      'update_inventory_metadata',
      expect.objectContaining({ p_item: 'i-gloves', p_reorder_source: 'recommended' }),
    );
    // The rooms join is dry-run-only; the apply path never pays for it.
    expect(queried).not.toContain('rooms');
  });
});
