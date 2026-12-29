import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadReceivingData: vi.fn(),
}));

vi.mock('@/lib/receiving/deliveries-load', () => ({
  loadReceivingData: mocks.loadReceivingData,
}));

import { loadMobileReceivingCount, loadMobileReceivingDetail } from '../receiving-load';

const ORG = '11111111-1111-4111-8111-111111111111';
const DELIVERY = '22222222-2222-4222-8222-222222222222';
const STOCK = '33333333-3333-4333-8333-333333333333';

function client(recommendationResult: { data: unknown; error: { message: string } | null }) {
  const maybeSingle = vi.fn().mockResolvedValue(recommendationResult);
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle,
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  const from = vi.fn().mockReturnValue(builder);
  return { sb: { from } as never, from, builder, maybeSingle };
}

function countClient(input: {
  deliveryCount: number | null;
  rooms: { id: string; name: string | null }[];
  stockCount?: number | null;
  errors?: Partial<Record<'recommendations' | 'rooms' | 'inventory_items', string>>;
}) {
  const calls: { table: string; selectArgs: unknown[]; filters: unknown[][] }[] = [];
  const from = vi.fn((table: 'recommendations' | 'rooms' | 'inventory_items') => {
    const call = { table, selectArgs: [] as unknown[], filters: [] as unknown[][] };
    calls.push(call);
    const result = {
      count:
        table === 'recommendations'
          ? input.deliveryCount
          : table === 'inventory_items'
            ? (input.stockCount ?? 0)
            : null,
      data: table === 'rooms' ? input.rooms : null,
      error: input.errors?.[table] ? { message: input.errors[table] } : null,
    };
    const chain = {
      select: vi.fn((...args: unknown[]) => {
        call.selectArgs = args;
        return chain;
      }),
      eq: vi.fn((...args: unknown[]) => {
        call.filters.push(['eq', ...args]);
        return chain;
      }),
      is: vi.fn((...args: unknown[]) => {
        call.filters.push(['is', ...args]);
        return chain;
      }),
      gt: vi.fn((...args: unknown[]) => {
        call.filters.push(['gt', ...args]);
        return chain;
      }),
      then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
    };
    return chain;
  });
  return { sb: { from } as never, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadReceivingData.mockResolvedValue({
    deliveries: [],
    receivingStock: [],
    rooms: [],
    receivingRoom: null,
  });
});

describe('loadMobileReceivingDetail', () => {
  it('loads an exact awaiting-receipt recommendation directly without the 50-row list limit', async () => {
    const H = client({
      data: {
        id: DELIVERY,
        inventory_item_id: 'item-1',
        expected_qty: 12,
        inventory_items: { display_name: 'Renamed after ordering', category: 'PPE' },
        selected_product: {
          displayName: 'Nitrile gloves',
          title: 'Acme medium nitrile gloves',
          packSize: 12,
          unit: 'each',
        },
      },
      error: null,
    });

    await expect(loadMobileReceivingDetail(H.sb, ORG, DELIVERY)).resolves.toEqual({
      kind: 'delivery',
      delivery: {
        id: DELIVERY,
        inventoryItemId: 'item-1',
        productName: 'Nitrile gloves',
        expectedQuantity: 12,
        category: 'PPE',
      },
    });
    expect(H.from).toHaveBeenCalledWith('recommendations');
    expect(H.builder.eq).toHaveBeenCalledWith('organization_id', ORG);
    expect(H.builder.eq).toHaveBeenCalledWith('id', DELIVERY);
    expect(H.builder.eq).toHaveBeenCalledWith('status', 'awaiting_receipt');
    expect(mocks.loadReceivingData).not.toHaveBeenCalled();
  });

  it('falls back to the current receiving page for an exact stock item and placement context', async () => {
    const H = client({ data: null, error: null });
    mocks.loadReceivingData.mockResolvedValue({
      deliveries: [],
      receivingStock: [
        {
          id: STOCK,
          name: 'Soap',
          quantityOnHand: 7,
          category: null,
          canPlace: true,
        },
      ],
      rooms: [{ id: 'room-1', name: 'Supply', buildingName: 'Harbor House' }],
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
    });

    await expect(loadMobileReceivingDetail(H.sb, ORG, STOCK)).resolves.toEqual({
      kind: 'stock',
      stock: {
        id: STOCK,
        productName: 'Soap',
        quantityOnHand: 7,
        category: null,
        canPlace: true,
      },
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
      destinations: [{ id: 'room-1', roomName: 'Supply', buildingName: 'Harbor House' }],
    });
    expect(mocks.loadReceivingData).toHaveBeenCalledWith(H.sb, ORG);
  });

  it('returns null when neither an active delivery nor receiving stock matches', async () => {
    const H = client({ data: null, error: null });

    await expect(loadMobileReceivingDetail(H.sb, ORG, DELIVERY)).resolves.toBeNull();
  });

  it('surfaces a direct recommendation read failure instead of disguising it as missing', async () => {
    const H = client({ data: null, error: { message: 'recommendations unavailable' } });

    await expect(loadMobileReceivingDetail(H.sb, ORG, DELIVERY)).rejects.toThrow(
      'recommendations unavailable',
    );
    expect(mocks.loadReceivingData).not.toHaveBeenCalled();
  });
});

describe('loadMobileReceivingCount', () => {
  it('uses uncapped exact counts for awaiting deliveries and positive Receiving-room stock', async () => {
    const H = countClient({
      deliveryCount: 74,
      rooms: [
        { id: 'room-1', name: 'Supply' },
        { id: 'receiving-1', name: ' Receiving ' },
      ],
      stockCount: 11,
    });

    await expect(loadMobileReceivingCount(H.sb, ORG)).resolves.toBe(85);

    const deliveries = H.calls.find((call) => call.table === 'recommendations');
    expect(deliveries?.selectArgs).toEqual(['id', { count: 'exact', head: true }]);
    expect(deliveries?.filters).toContainEqual(['eq', 'organization_id', ORG]);
    expect(deliveries?.filters).toContainEqual(['eq', 'status', 'awaiting_receipt']);
    const stock = H.calls.find((call) => call.table === 'inventory_items');
    expect(stock?.selectArgs).toEqual(['id', { count: 'exact', head: true }]);
    expect(stock?.filters).toContainEqual(['eq', 'organization_id', ORG]);
    expect(stock?.filters).toContainEqual(['eq', 'room_id', 'receiving-1']);
    expect(stock?.filters).toContainEqual(['is', 'removed_at', null]);
    expect(stock?.filters).toContainEqual(['gt', 'quantity_on_hand', 0]);
  });

  it('returns the exact delivery count without querying stock when no Receiving room exists', async () => {
    const H = countClient({ deliveryCount: 61, rooms: [{ id: 'room-1', name: 'Supply' }] });

    await expect(loadMobileReceivingCount(H.sb, ORG)).resolves.toBe(61);
    expect(H.calls.some((call) => call.table === 'inventory_items')).toBe(false);
  });

  it.each(['recommendations', 'rooms', 'inventory_items'] as const)(
    'surfaces an exact %s count failure instead of under-reporting work',
    async (table) => {
      const H = countClient({
        deliveryCount: 2,
        rooms: [{ id: 'receiving-1', name: 'Receiving' }],
        stockCount: 3,
        errors: { [table]: `${table} unavailable` },
      });

      await expect(loadMobileReceivingCount(H.sb, ORG)).rejects.toThrow(`${table} unavailable`);
    },
  );
});
