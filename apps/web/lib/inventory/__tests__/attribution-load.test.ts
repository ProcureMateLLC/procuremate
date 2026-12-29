import { describe, it, expect, vi } from 'vitest';
import { loadItemAttribution } from '../attribution-load';

function sbWith(itemFound: boolean, changeRows: unknown[]) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'inventory_items') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          is: vi.fn().mockReturnThis(),
          maybeSingle: vi
            .fn()
            .mockResolvedValue({ data: itemFound ? { id: 'i1' } : null, error: null }),
        };
      }
      // inventory_changes
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: changeRows, error: null }),
      };
    }),
  };
}

describe('loadItemAttribution', () => {
  it('rolls out-flow up by person, heaviest first', async () => {
    const rows = [
      { quantity_delta: -3, transfer_id: null, actor: { name: 'Jamie', email: null } },
      { quantity_delta: -2, transfer_id: null, actor: { name: 'Jamie', email: null } },
      { quantity_delta: -10, transfer_id: null, actor: { name: 'Alex', email: null } },
    ];
    const attr = await loadItemAttribution(sbWith(true, rows) as never, 'o1', 'i1');
    expect(attr?.byPerson).toEqual([
      { actorName: 'Alex', outUnits: 10 },
      { actorName: 'Jamie', outUnits: 5 },
    ]);
    expect(attr?.flaggedItems).toEqual([]);
  });

  it('excludes transfer legs and actor-less system writes', async () => {
    const rows = [
      { quantity_delta: -5, transfer_id: 't-1', actor: { name: 'Jamie', email: null } }, // transfer → excluded
      { quantity_delta: -4, transfer_id: null, actor: null }, // no actor → excluded
      { quantity_delta: -1, transfer_id: null, actor: { name: 'Alex', email: null } },
    ];
    const attr = await loadItemAttribution(sbWith(true, rows) as never, 'o1', 'i1');
    expect(attr?.byPerson).toEqual([{ actorName: 'Alex', outUnits: 1 }]);
  });

  it('falls back to email when a user has no name', async () => {
    const rows = [
      { quantity_delta: -2, transfer_id: null, actor: { name: null, email: 'a@b.com' } },
    ];
    const attr = await loadItemAttribution(sbWith(true, rows) as never, 'o1', 'i1');
    expect(attr?.byPerson).toEqual([{ actorName: 'a@b.com', outUnits: 2 }]);
  });

  it('returns null when the item is not in the org (→ 404)', async () => {
    const attr = await loadItemAttribution(sbWith(false, []) as never, 'o1', 'nope');
    expect(attr).toBeNull();
  });
});
