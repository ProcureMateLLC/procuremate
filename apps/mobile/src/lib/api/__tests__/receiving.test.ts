import { loadReceiving, loadReceivingDetail } from '../receiving';

const deliveryId = '11111111-1111-4111-8111-111111111111';
const itemId = '22222222-2222-4222-8222-222222222222';
const roomId = '33333333-3333-4333-8333-333333333333';

const page = {
  deliveries: [
    {
      id: deliveryId,
      inventoryItemId: itemId,
      productName: 'Nitrile gloves',
      expectedQuantity: 12,
      category: 'PPE',
    },
  ],
  receivingStock: [
    {
      id: itemId,
      productName: 'Hand soap',
      quantityOnHand: 7,
      category: null,
      canPlace: true,
    },
  ],
  destinations: [{ id: roomId, roomName: 'Supply', buildingName: 'Harbor House' }],
  receivingRoom: { id: roomId, name: 'Receiving' },
};

function clientWith(value: unknown) {
  return { get: jest.fn().mockImplementation((_path, schema) => schema.parseAsync(value)) };
}

it('loads and strictly validates the source-backed Receiving page', async () => {
  const client = clientWith(page);

  await expect(loadReceiving({ client })).resolves.toEqual(page);
  expect(client.get).toHaveBeenCalledWith('/api/mobile/receiving', expect.anything(), {
    signal: undefined,
  });

  const invalidClient = clientWith({ ...page, fabricatedPurchaseOrder: 'PO-1' });
  await expect(loadReceiving({ client: invalidClient })).rejects.toThrow();
});

it('loads exact delivery and stock detail routes with strict discriminated contracts', async () => {
  const delivery = { kind: 'delivery', delivery: page.deliveries[0] };
  const deliveryClient = clientWith(delivery);
  await expect(loadReceivingDetail(deliveryId, { client: deliveryClient })).resolves.toEqual(
    delivery,
  );
  expect(deliveryClient.get).toHaveBeenCalledWith(
    `/api/mobile/receiving/${deliveryId}`,
    expect.anything(),
    { signal: undefined },
  );

  const stock = {
    kind: 'stock',
    stock: page.receivingStock[0],
    destinations: page.destinations,
    receivingRoom: page.receivingRoom,
  };
  await expect(loadReceivingDetail(itemId, { client: clientWith(stock) })).resolves.toEqual(stock);

  await expect(
    loadReceivingDetail(itemId, {
      client: clientWith({ ...stock, kind: 'delivery' }),
    }),
  ).rejects.toThrow();
});

it.each(['', 'not-a-uuid', '../requests', `${deliveryId}/extra`])(
  'rejects an invalid receiving identifier before network IO: %s',
  (id) => {
    const client = clientWith(page);
    expect(() => loadReceivingDetail(id, { client })).toThrow();
    expect(client.get).not.toHaveBeenCalled();
  },
);

it.each([
  [
    'negative expected quantity',
    { ...page, deliveries: [{ ...page.deliveries[0], expectedQuantity: -1 }] },
  ],
  [
    'negative receiving stock',
    { ...page, receivingStock: [{ ...page.receivingStock[0], quantityOnHand: -1 }] },
  ],
  ['malformed destination', { ...page, destinations: [{ ...page.destinations[0], id: 'room' }] }],
])('rejects %s', async (_label, value) => {
  await expect(loadReceiving({ client: clientWith(value) })).rejects.toThrow();
});
