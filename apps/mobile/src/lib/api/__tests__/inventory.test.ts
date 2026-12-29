import type { MobileReadOptions } from '../read-options';
import {
  createRoomItems,
  loadInventory,
  loadItemDetail,
  mobileInventoryPageSchema,
  removeItem,
  restoreItem,
  setItemUnit,
  undoChange,
} from '../inventory';
import { loadLocations } from '../locations';
import { loadReports } from '../reports';
import { loadTimeline } from '../timeline';
import { ids, inventoryPage } from '../../../test/tracking-fixtures';

it.each(['needs_review', 'conflict'] as const)('serializes review filter %s', async (review) => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue({ items: [], nextCursor: null, total: 0 });

  await loadInventory({ review, limit: 25 }, { client: { get }, signal });

  expect(get).toHaveBeenCalledWith(
    `/api/mobile/inventory?review=${review}&limit=25`,
    mobileInventoryPageSchema,
    { signal },
  );
});

it('serializes inventory filters in the documented stable order', async () => {
  const get = jest.fn().mockResolvedValue(inventoryPage);
  await loadInventory(
    {
      q: 'gloves',
      room: ids.room,
      building: ids.building,
      status: 'running_low',
      verdict: 'move',
      review: 'needs_review',
      cursor: 'page-1',
      limit: 25,
    },
    { client: { get } },
  );
  expect(get.mock.calls[0]?.[0]).toBe(
    `/api/mobile/inventory?q=gloves&room=${ids.room}&building=${ids.building}&status=running_low&verdict=move&review=needs_review&cursor=page-1&limit=25`,
  );
});

it('creates room items through the durable write client with the replay key', async () => {
  const receipt = { lines_applied: 2, item_ids: [ids.item, ids.item] };
  const request = jest
    .fn()
    .mockImplementation((_path, schema, options) => schema.parseAsync(receipt).then(() => options))
    .mockResolvedValue(receipt);

  await expect(
    createRoomItems(
      {
        roomId: ids.room,
        lines: [
          { display_name: 'Canned soup', quantity: 12 },
          { display_name: 'Paper towels', quantity: 4 },
        ],
        requestKey: 'add-abc',
      },
      { client: { request } },
    ),
  ).resolves.toEqual(receipt);

  expect(request).toHaveBeenCalledWith('/api/mobile/inventory', expect.anything(), {
    body: {
      room_id: ids.room,
      lines: [
        { display_name: 'Canned soup', quantity: 12 },
        { display_name: 'Paper towels', quantity: 4 },
      ],
    },
    idempotencyKey: 'add-abc',
    method: 'POST',
    signal: undefined,
  });
});

it('rejects a create receipt that carries anything beyond the contract', async () => {
  const request = jest
    .fn()
    .mockImplementation((_path, schema) =>
      schema.parseAsync({ lines_applied: 1, item_ids: [ids.item], smuggled: true }),
    );

  await expect(
    createRoomItems(
      { roomId: ids.room, lines: [{ display_name: 'Soup', quantity: 1 }], requestKey: 'add-x' },
      { client: { request } },
    ),
  ).rejects.toThrow();
});

it.each([
  ['item detail', (options: MobileReadOptions) => loadItemDetail(ids.item, options)],
  ['locations', (options: MobileReadOptions) => loadLocations(options)],
  ['timeline', (options: MobileReadOptions) => loadTimeline({}, options)],
  ['reports', (options: MobileReadOptions) => loadReports(options)],
] as const)('passes the TanStack abort signal through the %s adapter', async (_name, load) => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(undefined);
  await load({ client: { get }, signal });
  expect(get).toHaveBeenCalledWith(expect.any(String), expect.anything(), { signal });
});

describe('item edit writes', () => {
  const itemId = '11111111-1111-4111-8111-111111111111';
  const changeId = '22222222-2222-4222-8222-222222222222';

  it('removes through DELETE and validates the receipt', async () => {
    const request = jest.fn().mockResolvedValue({ id: itemId });
    await expect(removeItem({ itemId }, { client: { request } })).resolves.toEqual({ id: itemId });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/inventory/${itemId}`,
      expect.anything(),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('restores through POST', async () => {
    const request = jest.fn().mockResolvedValue({ id: itemId });
    await expect(restoreItem({ itemId }, { client: { request } })).resolves.toEqual({ id: itemId });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/inventory/${itemId}/restore`,
      expect.anything(),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('undoes a change through POST and returns the correction id', async () => {
    const request = jest.fn().mockResolvedValue({ correction_change_id: changeId });
    await expect(undoChange({ changeId }, { client: { request } })).resolves.toEqual({
      correction_change_id: changeId,
    });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/inventory/changes/${changeId}/undo`,
      expect.anything(),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('sets the unit an item is counted in through PUT, with no request key', async () => {
    const request = jest.fn(async (_path: string, schema: { parse: (value: unknown) => unknown }) =>
      schema.parse({ id: itemId, unit: 'bottle' }),
    );
    await expect(
      setItemUnit({ itemId, unit: 'bottle' }, { client: { request } as never }),
    ).resolves.toEqual({ id: itemId, unit: 'bottle' });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/inventory/${itemId}/unit`,
      expect.anything(),
      {
        body: { unit: 'bottle' },
        method: 'PUT',
        signal: undefined,
      },
    );
  });

  it('refuses an invalid item id before transport', () => {
    const request = jest.fn();
    expect(() =>
      setItemUnit({ itemId: 'nope', unit: 'bottle' }, { client: { request } }),
    ).toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
