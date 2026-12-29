import { describe, expect, it, vi } from 'vitest';
import { executeInventoryTransfer } from '../transfer-command';
import type { TransferCommandError } from '../transfer-command';

const FROM_ITEM_ID = '11111111-1111-4111-8111-111111111111';
const TO_ROOM_ID = '22222222-2222-4222-8222-222222222222';

describe('executeInventoryTransfer', () => {
  it('uses the single atomic apply_transfer seam and returns its complete receipt', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        moved: 3,
        to_item_id: '33333333-3333-4333-8333-333333333333',
        transfer_id: '44444444-4444-4444-8444-444444444444',
      },
      error: null,
    });

    await expect(
      executeInventoryTransfer({ rpc } as never, {
        fromItemId: FROM_ITEM_ID,
        quantity: 3,
        toRoomId: TO_ROOM_ID,
      }),
    ).resolves.toEqual({
      moved: 3,
      to_location_id: TO_ROOM_ID,
      dest_item_id: '33333333-3333-4333-8333-333333333333',
      transfer_id: '44444444-4444-4444-8444-444444444444',
      replayed: false,
    });
    expect(rpc).toHaveBeenCalledWith('apply_transfer', {
      p_from_item: FROM_ITEM_ID,
      p_quantity: 3,
      p_source: 'manual',
      p_to_room_id: TO_ROOM_ID,
    });
  });

  // The handheld branch. Same receipt shape, different RPC, and the request key
  // is what makes a retried queue flush safe.
  it('spends a durable request key when the caller names its request', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { moved: 3, to_item_id: null, transfer_id: null, replayed: true },
      error: null,
    });

    await expect(
      executeInventoryTransfer({ rpc } as never, {
        fromItemId: FROM_ITEM_ID,
        quantity: 3,
        toRoomId: TO_ROOM_ID,
        requestId: 'capture-queue-77',
      }),
    ).resolves.toMatchObject({ moved: 3, replayed: true });
    expect(rpc).toHaveBeenCalledWith('apply_transfer_idempotent', {
      p_from_item: FROM_ITEM_ID,
      p_quantity: 3,
      p_request_id: 'capture-queue-77',
      p_source: 'manual',
      p_to_room_id: TO_ROOM_ID,
    });
  });

  it('preserves the existing web receipt fallbacks', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: {}, error: null });

    await expect(
      executeInventoryTransfer({ rpc } as never, {
        fromItemId: FROM_ITEM_ID,
        quantity: 2,
        toRoomId: TO_ROOM_ID,
      }),
    ).resolves.toEqual({
      moved: 2,
      to_location_id: TO_ROOM_ID,
      dest_item_id: null,
      transfer_id: null,
      replayed: false,
    });
  });

  it('raises a typed command error for tenant, stale-stock, and unexpected RPC failures', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'invalid: only 1 on hand to move' },
    });

    await expect(
      executeInventoryTransfer({ rpc } as never, {
        fromItemId: FROM_ITEM_ID,
        quantity: 2,
        toRoomId: TO_ROOM_ID,
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<TransferCommandError>>({
        message: 'invalid: only 1 on hand to move',
        name: 'TransferCommandError',
      }),
    );
  });
});
