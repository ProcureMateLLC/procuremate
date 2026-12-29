import { describe, expect, it, vi } from 'vitest';
import { setWatchedStores } from '../watch-commands';

const ITEM = '11111111-1111-4111-8111-111111111111';
const STORE_A = '22222222-2222-4222-8222-222222222222';
const STORE_B = '33333333-3333-4333-8333-333333333333';

function client(result: { data: string[] | null; error: { message: string } | null }) {
  const rpc = vi.fn().mockResolvedValue(result);
  return { sb: { rpc } as never, rpc };
}

describe('setWatchedStores', () => {
  it('sets the whole watched set through the one guarded RPC', async () => {
    const { sb, rpc } = client({ data: [STORE_A, STORE_B], error: null });
    const result = await setWatchedStores(sb, { itemId: ITEM, vendorIds: [STORE_B, STORE_A] });
    expect(rpc).toHaveBeenCalledWith('set_price_watches', {
      p_item: ITEM,
      p_vendor_ids: [STORE_B, STORE_A],
    });
    // What the database now watches, not what was asked for.
    expect(result).toEqual({ watchedVendorIds: [STORE_A, STORE_B] });
  });

  it('can clear every watch on the product', async () => {
    const { sb, rpc } = client({ data: [], error: null });
    expect(await setWatchedStores(sb, { itemId: ITEM, vendorIds: [] })).toEqual({
      watchedVendorIds: [],
    });
    expect(rpc).toHaveBeenCalledWith('set_price_watches', { p_item: ITEM, p_vendor_ids: [] });
  });

  it('throws the RPC message so the route can map its prefix', async () => {
    const { sb } = client({
      data: null,
      error: { message: 'forbidden: only an owner or manager can choose which stores to watch' },
    });
    await expect(setWatchedStores(sb, { itemId: ITEM, vendorIds: [STORE_A] })).rejects.toThrow(
      'forbidden: only an owner or manager can choose which stores to watch',
    );
  });
});
