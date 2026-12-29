import type { MobileTransferReceipt } from '@procuremate/shared-types';
import { mobileTransferReceiptSchema, transferInventory } from '../transfer';

const FROM_ITEM_ID = '11111111-1111-4111-8111-111111111111';
const TO_ROOM_ID = '22222222-2222-4222-8222-222222222222';
const receipt: MobileTransferReceipt = {
  moved: 4,
  to_location_id: TO_ROOM_ID,
  dest_item_id: '33333333-3333-4333-8333-333333333333',
  transfer_id: '44444444-4444-4444-8444-444444444444',
  replayed: false,
};

it('posts an exact transfer intent to the versioned mobile route with a stable replay key', async () => {
  const post = jest.fn().mockResolvedValue(receipt);

  await expect(
    transferInventory(
      { fromItemId: FROM_ITEM_ID, quantity: 4, toRoomId: TO_ROOM_ID },
      'stable-transfer-key',
      { post },
    ),
  ).resolves.toEqual(receipt);
  expect(post).toHaveBeenCalledWith(
    `/api/mobile/inventory/${FROM_ITEM_ID}/transfer`,
    { quantity: 4, to_location_id: TO_ROOM_ID },
    mobileTransferReceiptSchema,
    'stable-transfer-key',
  );
});

it.each([
  [{ fromItemId: 'bad', quantity: 4, toRoomId: TO_ROOM_ID }],
  [{ fromItemId: FROM_ITEM_ID, quantity: 0, toRoomId: TO_ROOM_ID }],
  [{ fromItemId: FROM_ITEM_ID, quantity: 2_147_483_648, toRoomId: TO_ROOM_ID }],
  [{ fromItemId: FROM_ITEM_ID, quantity: 4, toRoomId: 'bad' }],
])('rejects malformed transfer input without network work', async (input) => {
  const post = jest.fn();
  await expect(transferInventory(input, 'key', { post })).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it('exact-parses the complete transfer receipt', () => {
  expect(mobileTransferReceiptSchema.parse(receipt)).toEqual(receipt);
  expect(mobileTransferReceiptSchema.safeParse({ ...receipt, created_dest: true }).success).toBe(
    false,
  );
  expect(mobileTransferReceiptSchema.safeParse({ ...receipt, moved: 0 }).success).toBe(false);
  expect(mobileTransferReceiptSchema.safeParse({ ...receipt, transfer_id: 'bad' }).success).toBe(
    false,
  );
});
