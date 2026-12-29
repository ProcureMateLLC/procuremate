import { describe, it, expect, vi } from 'vitest';
import {
  addCameraReadingToRoom,
  createInventoryItem,
  applyInventoryChange,
  InventoryRpcError,
  softRemoveInventoryItem,
  setOrgSetting,
  unsnoozeRecommendation,
} from '../writes';

const mockRpc = vi.fn();
const supabaseMock = { rpc: mockRpc } as unknown as Parameters<typeof createInventoryItem>[0];

describe('inventory writes wrappers', () => {
  it('createInventoryItem calls rpc("create_inventory_item") with snake-case params', async () => {
    mockRpc.mockResolvedValueOnce({ data: 'item-1', error: null });
    const id = await createInventoryItem(supabaseMock, {
      canonicalItemId: 'c-1',
      displayName: 'Gloves',
      initialQuantity: 5,
      source: 'manual',
    });
    expect(mockRpc).toHaveBeenCalledWith('create_inventory_item', {
      p_canonical_item_id: 'c-1',
      p_display_name: 'Gloves',
      p_initial_quantity: 5,
      p_source: 'manual',
      p_zone_id: null,
    });
    expect(id).toBe('item-1');
  });

  it('applyInventoryChange shapes resolution_proof correctly', async () => {
    mockRpc.mockResolvedValueOnce({ data: 'change-1', error: null });
    const id = await applyInventoryChange(supabaseMock, {
      itemId: 'i-1',
      delta: -2,
      source: 'manual',
      proof: { kind: 'user_stated' },
    });
    expect(mockRpc).toHaveBeenCalledWith('apply_inventory_change_v2', {
      p_item: 'i-1',
      p_delta: -2,
      p_source: 'manual',
      p_resolution_proof: { kind: 'user_stated', ref_id: null },
    });
    expect(id).toBe('change-1');
  });

  it('softRemoveInventoryItem throws on RPC error', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'forbidden' } });
    await expect(
      softRemoveInventoryItem(supabaseMock, { itemId: 'i-1', reason: 'oops' }),
    ).rejects.toThrow('forbidden');
  });
});

describe('setOrgSetting', () => {
  it('calls rpc("set_org_setting") with key and jsonb-wrapped value', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await setOrgSetting(supabaseMock, {
      key: 'optimization.default_mode',
      value: 'cheapest',
    });
    expect(mockRpc).toHaveBeenCalledWith('set_org_setting', {
      p_key: 'optimization.default_mode',
      p_value: 'cheapest',
    });
  });

  it('throws when RPC returns an error', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'forbidden: capability' } });
    await expect(
      setOrgSetting(supabaseMock, { key: 'optimization.default_mode', value: 'smart' }),
    ).rejects.toThrow('forbidden: capability');
  });
});

describe('unsnoozeRecommendation', () => {
  it('calls rpc("unsnooze_recommendation") with the rec id', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await unsnoozeRecommendation(supabaseMock, { recId: 'rec-1' });
    expect(mockRpc).toHaveBeenCalledWith('unsnooze_recommendation', { p_rec: 'rec-1' });
  });
});

describe('addCameraReadingToRoom', () => {
  it('calls rpc("add_camera_reading_to_room") with exactly the four arguments', async () => {
    mockRpc.mockResolvedValueOnce({ data: 'item-9', error: null });
    await expect(
      addCameraReadingToRoom(supabaseMock, {
        resultId: 'r-1',
        canonicalItemId: 'c-1',
        displayName: 'Listerine Cool Mint',
        quantity: 0,
      }),
    ).resolves.toBe('item-9');
    expect(mockRpc).toHaveBeenCalledWith('add_camera_reading_to_room', {
      p_result: 'r-1',
      p_canonical_item_id: 'c-1',
      p_display_name: 'Listerine Cool Mint',
      p_quantity: 0,
    });
  });

  it('keeps the code and detail of a refusal, which unwrap would drop', async () => {
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: {
        message: 'conflict: product already on room list',
        code: 'P0001',
        details: 'item-1',
      },
    });
    const error = await addCameraReadingToRoom(supabaseMock, {
      resultId: 'r-1',
      canonicalItemId: 'c-1',
      displayName: 'Rinse',
      quantity: 2,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InventoryRpcError);
    expect(error).toMatchObject({
      message: 'conflict: product already on room list',
      code: 'P0001',
      details: 'item-1',
    });
  });
});
