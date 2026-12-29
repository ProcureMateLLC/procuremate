import { describe, it, expect, vi } from 'vitest';
import { searchInventoryFuzzy, itemsInLocation } from '../fuzzy-search';

const ORG = '00000000-0000-0000-0000-000000000001';

describe('searchInventoryFuzzy', () => {
  it('normalizes the query and calls the RPC, shaping enriched hits', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'i-1',
          display_name: 'Bed Frames',
          category: 'other',
          quantity_on_hand: 24,
          reorder_point: 10,
          unit: null,
          location: 'Bedroom',
          zone: null,
          score: 0.42,
        },
      ],
      error: null,
    });
    const result = await searchInventoryFuzzy({ rpc } as never, ORG, '  Bed   Frames ');
    expect(rpc).toHaveBeenCalledWith('search_inventory_fuzzy', {
      p_org: ORG,
      p_query: 'bed frame', // normalized
      p_limit: 20,
    });
    expect(result.items).toEqual([
      {
        id: 'i-1',
        display_name: 'Bed Frames',
        category: 'other',
        quantity_on_hand: 24,
        reorder_point: 10,
        unit: null,
        location: 'Bedroom',
        zone: null,
      },
    ]);
  });

  it('throws on empty query without calling the RPC', async () => {
    const rpc = vi.fn();
    await expect(searchInventoryFuzzy({ rpc } as never, ORG, '   ')).rejects.toThrow(/query/i);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('throws the RPC error message', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } });
    await expect(searchInventoryFuzzy({ rpc } as never, ORG, 'x')).rejects.toThrow('boom');
  });
});

describe('itemsInLocation', () => {
  it('returns the RPC payload for a matched room', async () => {
    const payload = {
      matched: true,
      locationName: 'Bedroom',
      items: [
        {
          id: 'i-1',
          display_name: 'Bed Frames',
          quantity_on_hand: 24,
          unit: null,
          category: 'other',
        },
      ],
      available: [],
    };
    const rpc = vi.fn().mockResolvedValue({ data: payload, error: null });
    const result = await itemsInLocation({ rpc } as never, ORG, 'bedroom');
    expect(rpc).toHaveBeenCalledWith('items_in_location', {
      p_org: ORG,
      p_location: 'bedroom',
      p_limit: 50,
    });
    expect(result).toEqual(payload);
  });

  it('surfaces available rooms on a miss', async () => {
    const payload = {
      matched: false,
      locationName: null,
      items: [],
      available: ['Bedroom', 'Kitchen'],
    };
    const rpc = vi.fn().mockResolvedValue({ data: payload, error: null });
    const result = await itemsInLocation({ rpc } as never, ORG, 'attic');
    expect(result.matched).toBe(false);
    expect(result.available).toEqual(['Bedroom', 'Kitchen']);
  });

  it('throws on blank location without calling the RPC', async () => {
    const rpc = vi.fn();
    await expect(itemsInLocation({ rpc } as never, ORG, '   ')).rejects.toThrow(/location/i);
    expect(rpc).not.toHaveBeenCalled();
  });
});
