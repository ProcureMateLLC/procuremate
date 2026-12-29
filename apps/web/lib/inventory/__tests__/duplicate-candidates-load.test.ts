import { describe, expect, it, vi } from 'vitest';
import { findDuplicateCandidates } from '../duplicate-candidates-load';

const ORG = 'org-1';

describe('findDuplicateCandidates', () => {
  it('returns [] for a blank name without hitting the RPC', async () => {
    const rpc = vi.fn();
    const sb = { rpc } as unknown as Parameters<typeof findDuplicateCandidates>[0];
    expect(await findDuplicateCandidates(sb, ORG, '   ')).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps RPC rows and applies the fuzzy filter (drops sub-threshold + exact)', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        { id: 'a', display_name: 'Sunny D', location: 'Pantry', score: 0.7 },
        { id: 'b', display_name: 'Sprite', location: null, score: 0.4 }, // below 0.55
        { id: 'c', display_name: 'sunnyd', location: null, score: 0.99 }, // exact-normalized
      ],
      error: null,
    });
    const sb = { rpc } as unknown as Parameters<typeof findDuplicateCandidates>[0];
    const out = await findDuplicateCandidates(sb, ORG, 'Sunnyd');
    expect(out).toEqual([{ itemId: 'a', displayName: 'Sunny D', roomName: 'Pantry', score: 0.7 }]);
    expect(rpc).toHaveBeenCalledWith('search_inventory_fuzzy', {
      p_org: ORG,
      p_query: 'sunnyd',
      p_limit: 20,
    });
  });

  it('merge mode: lower threshold keeps compound-name twins; help-me candidates dropped', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        // The flagship pair: trigram similarity of "sunnyd" vs "sunny d" is 0.5 —
        // below the add-flow threshold, above the merge-picker one.
        { id: 'a', display_name: 'Sunny D', location: 'Pantry', score: 0.5 },
        { id: 'b', display_name: 'Sprite', location: null, score: 0.3 }, // below 0.4 — still out
        { id: 'c', display_name: 'Sunny-D Ade', location: null, score: 0.6 }, // help-me row
      ],
      error: null,
    });
    const inFn = vi.fn().mockResolvedValue({
      data: [
        { id: 'a', canonical_item_id: 'can-1' },
        { id: 'c', canonical_item_id: null },
      ],
      error: null,
    });
    const from = vi.fn(() => ({ select: () => ({ in: inFn }) }));
    const sb = { rpc, from } as unknown as Parameters<typeof findDuplicateCandidates>[0];
    const out = await findDuplicateCandidates(sb, ORG, 'SunnyD', { keepExactMatches: true });
    expect(out).toEqual([{ itemId: 'a', displayName: 'Sunny D', roomName: 'Pantry', score: 0.5 }]);
    expect(from).toHaveBeenCalledWith('inventory_items');
    expect(inFn).toHaveBeenCalledWith('id', ['a', 'b', 'c']);
  });

  it('default (add-flow) mode issues no canonical lookup and keeps the 0.55 threshold', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ id: 'a', display_name: 'Sunny D', location: null, score: 0.5 }],
      error: null,
    });
    const from = vi.fn();
    const sb = { rpc, from } as unknown as Parameters<typeof findDuplicateCandidates>[0];
    expect(await findDuplicateCandidates(sb, ORG, 'SunnyD')).toEqual([]);
    expect(from).not.toHaveBeenCalled();
  });

  it('throws on an RPC error', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } });
    const sb = { rpc } as unknown as Parameters<typeof findDuplicateCandidates>[0];
    await expect(findDuplicateCandidates(sb, ORG, 'Widget')).rejects.toThrow('boom');
  });
});
