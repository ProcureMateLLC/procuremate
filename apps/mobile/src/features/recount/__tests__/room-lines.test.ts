import type { MobileInventoryPage } from '@procuremate/shared-types';

import { moveInventoryItem } from '../../../test/tracking-fixtures';
import { loadRoomLines } from '../room-lines';

const ROOM = '44444444-4444-4444-8444-444444444444';

function page(overrides: Partial<MobileInventoryPage>): MobileInventoryPage {
  return { items: [], nextCursor: null, total: 0, ...overrides };
}

it('follows every cursor at the largest page the server allows before returning', async () => {
  const masks = {
    ...moveInventoryItem,
    id: '11111111-1111-4111-8111-111111111112',
    displayName: 'Masks',
    quantityOnHand: 9,
  };
  const loadInventory = jest
    .fn()
    .mockResolvedValueOnce(page({ items: [moveInventoryItem], nextCursor: 'cursor-1', total: 2 }))
    .mockResolvedValueOnce(page({ items: [masks], nextCursor: null, total: 2 }));
  const signal = new AbortController().signal;

  const lines = await loadRoomLines(ROOM, { loadInventory, signal });

  expect(loadInventory.mock.calls).toEqual([
    [{ room: ROOM, limit: 100, cursor: undefined }, { signal }],
    [{ room: ROOM, limit: 100, cursor: 'cursor-1' }, { signal }],
  ]);
  expect(lines).toEqual([
    { id: moveInventoryItem.id, name: 'Gloves', quantityOnHand: 4, unit: 'box' },
    { id: masks.id, name: 'Masks', quantityOnHand: 9, unit: 'box' },
  ]);
});

it('keeps one line per item when a page boundary repeats a row', async () => {
  const loadInventory = jest
    .fn()
    .mockResolvedValueOnce(page({ items: [moveInventoryItem], nextCursor: 'cursor-1', total: 1 }))
    .mockResolvedValueOnce(page({ items: [moveInventoryItem], nextCursor: null, total: 1 }));

  const lines = await loadRoomLines(ROOM, { loadInventory });

  expect(lines).toHaveLength(1);
});

it('surfaces a failed page instead of counting half a room', async () => {
  const loadInventory = jest
    .fn()
    .mockResolvedValueOnce(page({ items: [moveInventoryItem], nextCursor: 'cursor-1', total: 2 }))
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });

  await expect(loadRoomLines(ROOM, { loadInventory })).rejects.toEqual({
    kind: 'offline',
    message: 'You appear to be offline',
  });
});
