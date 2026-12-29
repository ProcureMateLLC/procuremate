import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const mocks = vi.hoisted(() => ({
  createInventoryItem: vi.fn(),
  resolveOrCreateCanonical: vi.fn(),
}));
vi.mock('@/lib/inventory/writes', () => ({ createInventoryItem: mocks.createInventoryItem }));
vi.mock('@/lib/inventory/resolve-canonical', () => ({
  resolveOrCreateCanonical: mocks.resolveOrCreateCanonical,
}));

import { MobileItemCreateError, createItemsInRoom } from '../mobile-item-create';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const CLAIM_ID = '22222222-2222-4222-8222-222222222222';
const CANONICAL_ID = '33333333-3333-4333-8333-333333333333';
const ITEM_ID = '44444444-4444-4444-8444-444444444444';

const service = { from: vi.fn() } as never;

const canonicalRow = {
  id: CANONICAL_ID,
  canonical_name: 'Canned Soup',
  alt_names: [],
  category: 'food',
  unit_of_measure: 'cans',
};
const aliasRow = { alias: 'soup tins', canonical_item_id: CANONICAL_ID };

/** A client whose rpc claims successfully and whose table reads return rows. */
function client(overrides: { rpc?: ReturnType<typeof vi.fn> } = {}) {
  const rpc =
    overrides.rpc ??
    vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );
  const catalog = fakeFrom({ canonical_items: [canonicalRow] });
  const from = vi.fn((table: string) =>
    table === 'canonical_items'
      ? catalog(table)
      : {
          select: vi.fn(() => ({
            eq: vi.fn(() => Promise.resolve({ data: [aliasRow], error: null })),
          })),
        },
  );
  return { rpc, from } as never;
}

const input = {
  organizationId: 'org-1',
  vertical: 'nursing_home' as const,
  roomId: ROOM_ID,
  lines: [{ display_name: 'Canned soup', quantity: 12 }],
  requestId: 'item-create-abc',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveOrCreateCanonical.mockResolvedValue({
    id: CANONICAL_ID,
    displayName: 'Canned Soup',
    category: 'food',
    unit: 'cans',
  });
  mocks.createInventoryItem.mockResolvedValue(ITEM_ID);
});

describe('createItemsInRoom', () => {
  it('claims the request id BEFORE creating anything', async () => {
    const order: string[] = [];
    const rpc = vi.fn((name: string) => {
      order.push(name);
      return Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      );
    });
    mocks.createInventoryItem.mockImplementationOnce(() => {
      order.push('createInventoryItem');
      return Promise.resolve(ITEM_ID);
    });

    await createItemsInRoom(client({ rpc }), service, input);

    // The ordering IS the guarantee: create_inventory_item merges into an
    // existing (product, room) row and applies the quantity as a delta, so a
    // replay that slipped past the claim would count the shelf twice.
    expect(order).toEqual(['mobile_write_claim', 'createInventoryItem', 'mobile_write_complete']);
  });

  it('creates each line in the requested room through the shared write seam', async () => {
    const receipt = await createItemsInRoom(client(), service, {
      ...input,
      lines: [
        { display_name: 'Canned soup', quantity: 12 },
        { display_name: 'Paper towels', quantity: 4 },
      ],
    });

    expect(receipt).toEqual({ lines_applied: 2, item_ids: [ITEM_ID, ITEM_ID] });
    expect(mocks.createInventoryItem).toHaveBeenCalledTimes(2);
    expect(mocks.createInventoryItem).toHaveBeenCalledWith(expect.anything(), {
      canonicalItemId: CANONICAL_ID,
      displayName: 'Canned soup',
      initialQuantity: 12,
      source: 'manual',
      locationId: ROOM_ID,
    });
  });

  it('passes a zero quantity straight through: the row is created, no stock moves', async () => {
    // The RPC only applies a delta when the quantity is > 0, so a zero line
    // creates the product row and leaves the count alone — what the invoice
    // screen needs when it names a product the matcher missed.
    await createItemsInRoom(client(), service, {
      ...input,
      lines: [{ display_name: 'Mystery box', quantity: 0 }],
    });

    expect(mocks.createInventoryItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ displayName: 'Mystery box', initialQuantity: 0 }),
    );
  });

  it('resolves canonicals with the prefetched catalog and alias rows', async () => {
    await createItemsInRoom(client(), service, input);

    expect(mocks.resolveOrCreateCanonical).toHaveBeenCalledWith(expect.anything(), service, {
      vertical: 'nursing_home',
      displayName: 'Canned soup',
      orgId: 'org-1',
      canonicals: [canonicalRow],
      aliases: [aliasRow],
    });
  });

  it('returns the stored receipt and creates NOTHING when the key was already spent', async () => {
    const stored = { lines_applied: 3, item_ids: [ITEM_ID] };
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_receipt'
          ? { data: stored, error: null }
          : { data: null, error: null },
      ),
    );

    await expect(createItemsInRoom(client({ rpc }), service, input)).resolves.toEqual(stored);
    expect(mocks.createInventoryItem).not.toHaveBeenCalled();
  });

  // The batch is a sequence of writes, not one transaction. A half-created
  // batch must not be retried into double counts, so the key stays claimed and
  // the next attempt is refused rather than replayed.
  it('leaves the key claimed when a create fails part way', async () => {
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );
    mocks.createInventoryItem.mockRejectedValueOnce(new Error('forbidden: room not found in org'));

    await expect(createItemsInRoom(client({ rpc }), service, input)).rejects.toThrow(
      'forbidden: room not found in org',
    );
    expect(rpc).not.toHaveBeenCalledWith('mobile_write_complete', expect.anything());
  });

  // A failed receipt recording must not report a landed add as failed — the
  // person would retype it under a fresh key and count the shelf twice.
  it('returns the receipt even when recording it fails, because the items are in', async () => {
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : name === 'mobile_write_complete'
            ? { data: null, error: { message: 'connection reset' } }
            : { data: null, error: null },
      ),
    );

    await expect(createItemsInRoom(client({ rpc }), service, input)).resolves.toEqual({
      lines_applied: 1,
      item_ids: [ITEM_ID],
    });
  });

  it('surfaces an unresolvable in-flight claim as a conflict, not a success', async () => {
    const rpc = vi.fn((name: string) =>
      name === 'mobile_write_claim'
        ? Promise.resolve({ data: null, error: null })
        : Promise.resolve({
            data: null,
            error: { message: 'conflict: command in flight, please retry' },
          }),
    );

    await expect(createItemsInRoom(client({ rpc }), service, input)).rejects.toMatchObject({
      name: 'MobileItemCreateError',
      kind: 'conflict',
    });
    expect(mocks.createInventoryItem).not.toHaveBeenCalled();
  });

  it('raises a typed error when the claim itself fails', async () => {
    const rpc = vi.fn(() => Promise.resolve({ data: null, error: { message: 'boom' } }));

    await expect(createItemsInRoom(client({ rpc }), service, input)).rejects.toBeInstanceOf(
      MobileItemCreateError,
    );
    expect(mocks.createInventoryItem).not.toHaveBeenCalled();
  });
});
