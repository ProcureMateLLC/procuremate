import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CATALOG_READ_FAILED } from '@/lib/inventory/canonical-catalog-load';
import type { DeliveryLine } from '../stock-delivery';
import { stockDelivery } from '../stock-delivery-load';

const writes = vi.hoisted(() => ({
  applyInventoryChange: vi.fn(),
  createInventoryItem: vi.fn(),
}));

vi.mock('@/lib/inventory/writes', () => writes);
vi.mock('@/lib/inventory/match-canonical', () => ({
  matchCanonical: vi.fn(() => null),
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

interface RecRow {
  id: string;
  inventory_item_id: string | null;
  canonical_item_id: string | null;
  expected_qty: number | null;
}

function client(
  recommendations: RecRow[],
  options: { canonicalError?: string; receiveError?: string } = {},
) {
  const rpc = vi.fn().mockResolvedValue({ data: ITEM, error: null });
  const from = vi.fn((table: string) => {
    if (table !== 'recommendations' && table !== 'canonical_items' && table !== 'inventory_items') {
      throw new Error(`unexpected table ${table}`);
    }
    const result =
      table === 'recommendations'
        ? { data: recommendations, error: null }
        : {
            data: [],
            error: options.canonicalError ? { message: options.canonicalError } : null,
          };
    const chain: Record<string, unknown> = {
      then: (resolve: (value: typeof result) => unknown) => resolve(result),
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      in: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      gt: vi.fn(() => chain),
    };
    return chain;
  });
  if (options.receiveError) {
    rpc.mockResolvedValue({ error: { message: options.receiveError } });
  }
  return { sb: { from, rpc } as never, rpc };
}

const ITEM = '11111111-1111-4111-8111-111111111111';
const REC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_ITEM = '22222222-2222-4222-8222-222222222222';
const CANONICAL_A = '33333333-3333-4333-8333-333333333333';
const CANONICAL_B = '44444444-4444-4444-8444-444444444444';

function existing(recommendationId?: string, itemId = ITEM): DeliveryLine {
  return {
    mode: 'existing',
    ...(recommendationId ? { recommendation_id: recommendationId } : {}),
    inventory_item_id: itemId,
    quantity: 4,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  writes.applyInventoryChange.mockResolvedValue('change-1');
  writes.createInventoryItem.mockResolvedValue('item-new');
});

describe('stockDelivery explicit recommendation matching', () => {
  it('receives the exact selected recommendation when two await the same item', async () => {
    const { sb, rpc } = client([
      { id: REC_B, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'homeless_shelter',
      lines: [existing(REC_B)],
      proof: { kind: 'user_confirmed' },
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      'receive_matched_delivery',
      expect.objectContaining({
        p_rec: REC_B,
        p_quantity: 4,
        p_item: ITEM,
        p_stage_receiving: false,
      }),
    );
  });

  it('rejects a stale explicit recommendation before inventory writes', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [existing(REC_B)],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('conflict:');

    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(writes.createInventoryItem).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects an explicit recommendation attached to a different item before writes', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [existing(REC_A, '22222222-2222-4222-8222-222222222222')],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('invalid:');

    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects an explicit recommendation attached to a different canonical item before writes', async () => {
    const { sb, rpc } = client([
      {
        id: REC_A,
        inventory_item_id: null,
        canonical_item_id: CANONICAL_A,
        expected_qty: 4,
      },
    ]);

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [
          {
            mode: 'new',
            recommendation_id: REC_A,
            canonical_item_id: CANONICAL_B,
            display_name: 'Gloves',
            quantity: 4,
          },
        ],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('invalid:');

    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(writes.createInventoryItem).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects one explicit recommendation reused for incompatible lines before writes', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [existing(REC_A), existing(REC_A, OTHER_ITEM)],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('invalid:');

    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('keeps the legacy item fallback when no recommendation id is supplied', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'homeless_shelter',
      lines: [existing()],
      proof: { kind: 'invoice', ref_id: 'invoice-1' },
      invoiceId: 'invoice-1',
    });

    expect(rpc).toHaveBeenCalledWith(
      'receive_matched_delivery',
      expect.objectContaining({ p_rec: REC_A, p_invoice: 'invoice-1' }),
    );
  });

  it.each([
    [existing(REC_A), existing()],
    [existing(), existing(REC_A)],
  ])('rejects an explicit and legacy line collision before writes', async (first, second) => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [first, second],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('invalid:');

    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('surfaces canonical catalog read failures before writes', async () => {
    const { sb, rpc } = client([], { canonicalError: 'catalog unavailable' });

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [{ mode: 'new', display_name: 'Gloves', quantity: 4 }],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow(CATALOG_READ_FAILED);

    expect(writes.createInventoryItem).not.toHaveBeenCalled();
    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not report success when recommendation reconciliation fails', async () => {
    const { sb } = client(
      [{ id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 }],
      { receiveError: 'conflict: recommendation was already received' },
    );

    await expect(
      stockDelivery(sb, {
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        lines: [existing(REC_A)],
        proof: { kind: 'user_confirmed' },
      }),
    ).rejects.toThrow('conflict:');
    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
    expect(writes.createInventoryItem).not.toHaveBeenCalled();
  });

  it('preserves invoice proof and unit price while stock and reconciliation share one transaction', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 6 },
    ]);
    const result = await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'other',
      lines: [{ ...existing(REC_A), unit_price: 2.5 }],
      proof: { kind: 'invoice', ref_id: 'invoice-1' },
      invoiceId: 'invoice-1',
    });
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      'receive_matched_delivery',
      expect.objectContaining({
        p_quantity: 4,
        p_expected_qty: 6,
        p_reconcile_status: 'short',
        p_proof: { kind: 'invoice', ref_id: 'invoice-1' },
        p_invoice: 'invoice-1',
      }),
    );
    expect(result).toEqual({
      unmatched: [],
      linesApplied: 1,
      receivedMatched: 1,
      pricedLines: [{ inventoryItemId: ITEM, unitPrice: 2.5 }],
    });
    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
  });

  it('retains the standalone stock writer for an unmatched existing item', async () => {
    const { sb, rpc } = client([]);
    const result = await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'other',
      lines: [existing()],
      proof: { kind: 'user_confirmed' },
    });
    expect(writes.applyInventoryChange).toHaveBeenCalledExactlyOnceWith(sb, {
      itemId: ITEM,
      delta: 4,
      source: 'vendor_delivery',
      proof: { kind: 'user_confirmed' },
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(result.receivedMatched).toBe(0);
  });

  it('delegates Receiving staging of a matched item to the locked transaction', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: null, expected_qty: 4 },
    ]);
    await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'other',
      lines: [existing(REC_A)],
      proof: { kind: 'user_confirmed' },
      stageAllInReceiving: true,
    });
    expect(rpc).toHaveBeenCalledWith(
      'receive_matched_delivery',
      expect.objectContaining({
        p_stage_receiving: true,
        p_item: ITEM,
        p_invoice: null,
        p_proof: { kind: 'user_confirmed', ref_id: null },
      }),
    );
    expect(writes.createInventoryItem).not.toHaveBeenCalled();
    expect(writes.applyInventoryChange).not.toHaveBeenCalled();
  });

  it('keeps legacy canonical matching for a new line and returns the transaction stock item', async () => {
    const { sb, rpc } = client([
      { id: REC_A, inventory_item_id: ITEM, canonical_item_id: CANONICAL_A, expected_qty: 4 },
    ]);
    await stockDelivery(sb, {
      organizationId: 'org-1',
      vertical: 'other',
      lines: [{ mode: 'new', canonical_item_id: CANONICAL_A, display_name: 'Gloves', quantity: 4 }],
      proof: { kind: 'user_confirmed' },
    });
    expect(rpc).toHaveBeenCalledWith(
      'receive_matched_delivery',
      expect.objectContaining({
        p_item: null,
        p_canonical: CANONICAL_A,
        p_name: 'Gloves',
        p_rec: REC_A,
      }),
    );
    expect(writes.createInventoryItem).not.toHaveBeenCalled();
  });
});
