import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

vi.mock('server-only', () => ({}));
import { loadRoomProductCatalog } from '../room-product-catalog-load';

const ROOM = '22222222-2222-4222-a222-222222222222';
const ORG = '33333333-3333-4333-a333-333333333333';
const catalog = {
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  room_id: ROOM,
  truncated: false,
  items: [],
};

function client(data: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  return { rpc, sb: { rpc } as unknown as SupabaseClient<Database> };
}

describe('loadRoomProductCatalog', () => {
  it('uses the single snapshot RPC scoped to the verified tenant and room', async () => {
    const { sb, rpc } = client(catalog);
    expect(await loadRoomProductCatalog(sb, ORG, ROOM)).toEqual(catalog);
    expect(rpc).toHaveBeenCalledWith('camera_room_product_catalog', {
      p_organization_id: ORG,
      p_room_id: ROOM,
    });
  });

  it('does not substitute an empty catalog for a failed database read', async () => {
    const error = new Error('snapshot unavailable');
    await expect(loadRoomProductCatalog(client(null, error).sb, ORG, ROOM)).rejects.toBe(error);
  });

  it.each([
    { ...catalog, room_id: ORG },
    { ...catalog, snapshot_id: 'guessed' },
    { ...catalog, items: [{ display_name: 'Missing identity' }] },
    { ...catalog, organization_id: ORG },
  ])('rejects another room or malformed snapshot metadata', async (invalid) => {
    await expect(loadRoomProductCatalog(client(invalid).sb, ORG, ROOM)).rejects.toThrow();
  });
});
