import { describe, it, expect, vi } from 'vitest';
import {
  buildAddInventoryProposal,
  buildAdjustQuantityProposal,
  buildMoveStockProposal,
  buildSoftRemoveItemProposal,
  buildSnoozeRecProposal,
  buildUnsnoozeRecProposal,
  buildDismissRecProposal,
  buildAcceptRecProposal,
  buildSetOptimizationModeProposal,
  buildConfirmInvoiceProposal,
  buildAddVendorProposal,
  buildRemoveVendorProposal,
  buildFindSavingsProposal,
} from '../writes';
import type { ItemToResearch } from '@/lib/buy-agent/compute';

const ORG_ID = 'org-1';

function mockSbWithItem(itemId: string, name: string) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi
              .fn()
              .mockResolvedValue({ data: { id: itemId, display_name: name }, error: null }),
          }),
        }),
      }),
    }),
    rpc: vi.fn(),
  };
}

function mockSbWithRec(recId: string, itemName: string, vendor: string, savings: number) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: recId,
                inventory_items: { display_name: itemName },
                suggested_vendor: { name: vendor },
                est_annual_savings: savings,
              },
              error: null,
            }),
          }),
        }),
      }),
    }),
    rpc: vi.fn(),
  };
}

// Rooms fixture for the required-room resolution (PM-168): two buildings that
// BOTH have a "Storage" room (the PM-335 wrong-facility hazard), plus a Pantry.
function mockSbWithRooms() {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({
          data: [
            { id: 'r-pantry', name: 'Pantry', locations: { name: 'Main Building' } },
            { id: 'r-store-epic', name: 'Storage', locations: { name: 'Epic' } },
            { id: 'r-store-lives', name: 'Storage', locations: { name: 'Lives' } },
          ],
          error: null,
        }),
      }),
    }),
    rpc: vi.fn(),
  };
}

describe('buildAddInventoryProposal', () => {
  it('resolves the room (case-insensitive) and stamps roomId/roomName on the proposal', async () => {
    const result = await buildAddInventoryProposal(mockSbWithRooms() as never, ORG_ID, {
      items: [{ name: 'Bandages', quantity: 50, unit: 'box' }],
      room: 'pantry',
    });
    expect(result.kind).toBe('write');
    expect(result.proposal.tool).toBe('add-inventory');
    if (result.proposal.tool === 'add-inventory') {
      expect(result.proposal.items).toHaveLength(1);
      expect(result.proposal.items[0]?.name).toBe('Bandages');
      expect(result.proposal.roomId).toBe('r-pantry');
      expect(result.proposal.roomName).toBe('Pantry');
    }
  });

  // A room Argus can't pin down is NOT a failure: it stages roomId: null and the
  // card asks with tap-to-pick chips. Failing the tool call instead is what used
  // to dead-end the user, because the option list died in the sanitizer.
  it.each([
    ['no room at all', undefined],
    ['a blank room', '  '],
    ['an unknown room', 'Basement'],
    ['a name two buildings share', 'Storage'],
  ])('stages with the room unset for %s', async (_label, room) => {
    const result = await buildAddInventoryProposal(mockSbWithRooms() as never, ORG_ID, {
      items: [{ name: 'Bandages', quantity: 50, unit: 'box' }],
      ...(room === undefined ? {} : { room }),
    });
    expect(result.kind).toBe('write');
    expect(result.proposal).toMatchObject({
      tool: 'add-inventory',
      roomId: null,
      roomName: null,
    });
  });

  it('still resolves a room the user named exactly', async () => {
    const result = await buildAddInventoryProposal(mockSbWithRooms() as never, ORG_ID, {
      items: [{ name: 'Bandages', quantity: 50, unit: 'box' }],
      room: 'Pantry',
    });
    expect(result.proposal).toMatchObject({ roomName: 'Pantry' });
  });

  it('disambiguates by "room (building)" form', async () => {
    const result = await buildAddInventoryProposal(mockSbWithRooms() as never, ORG_ID, {
      items: [{ name: 'Bandages', quantity: 50, unit: 'box' }],
      room: 'Storage (Epic)',
    });
    if (result.proposal.tool === 'add-inventory') {
      expect(result.proposal.roomId).toBe('r-store-epic');
      expect(result.proposal.roomName).toBe('Storage (Epic)');
    }
  });
});

describe('buildAdjustQuantityProposal', () => {
  it('resolves itemName and returns proposal', async () => {
    const sb = mockSbWithItem('i-1', 'Bandages');
    const result = await buildAdjustQuantityProposal(sb as never, ORG_ID, {
      itemId: 'i-1',
      delta: -3,
      reason: 'used',
    });
    expect(result.proposal.tool).toBe('adjust-quantity');
    if (result.proposal.tool === 'adjust-quantity') {
      expect(result.proposal.itemName).toBe('Bandages');
      expect(result.proposal.delta).toBe(-3);
    }
  });

  it('throws a "not found" ToolError pointing at search-inventory when no row matches', async () => {
    const sb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          }),
        }),
      }),
      rpc: vi.fn(),
    };
    await expect(
      buildAdjustQuantityProposal(sb as never, ORG_ID, {
        itemId: 'missing',
        delta: 1,
        reason: 'x',
      }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('search-inventory'),
    });
  });
});

// move-stock reads the source item (inventory_items: eq(org) → eq(id) →
// is(removed_at) → maybeSingle) AND the room list (rooms: eq(org) → array).
// The Pantry item lives with 40 on hand; two buildings share a "Storage" room.
function mockSbForMove(
  item: {
    display_name: string;
    quantity_on_hand: number;
    room_id: string | null;
    rooms: { name: string } | null;
  } | null,
) {
  return {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'inventory_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: () => ({ maybeSingle: () => Promise.resolve({ data: item, error: null }) }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () =>
            Promise.resolve({
              data: [
                { id: 'r-pantry', name: 'Pantry', locations: { name: 'Main Building' } },
                { id: 'r-store-epic', name: 'Storage', locations: { name: 'Epic' } },
                { id: 'r-store-lives', name: 'Storage', locations: { name: 'Lives' } },
              ],
              error: null,
            }),
        }),
      };
    }),
    rpc: vi.fn(),
  };
}

const PANTRY_ITEM = {
  display_name: 'Nitrile Gloves',
  quantity_on_hand: 40,
  room_id: 'r-pantry',
  rooms: { name: 'Pantry' },
};

describe('buildMoveStockProposal', () => {
  it('stages a transfer with the source room, resolved destination, and quantity', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Storage (Epic)',
      quantity: 12,
    });
    expect(result.kind).toBe('write');
    if (result.kind === 'write' && result.proposal.tool === 'move-stock') {
      expect(result.proposal.itemName).toBe('Nitrile Gloves');
      expect(result.proposal.fromRoomName).toBe('Pantry');
      expect(result.proposal.toRoomId).toBe('r-store-epic');
      expect(result.proposal.toRoomName).toBe('Storage (Epic)');
      expect(result.proposal.quantity).toBe(12);
    }
  });

  it('errors "not found" when the source item is missing or removed', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(null) as never, ORG_ID, {
      itemId: 'gone',
      toRoom: 'Pantry',
      quantity: 1,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') expect(result.error).toBe('not found');
  });

  it('surfaces the available rooms when the destination is unknown', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Basement',
      quantity: 1,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.error).toBe('invalid input');
      expect(result.detail).toMatch(/Pantry.*Storage \(Epic\).*Storage \(Lives\)/);
    }
  });

  it('rejects a move whose destination is the item’s current room', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Pantry',
      quantity: 5,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.error).toBe('invalid input');
      expect(result.detail).toMatch(/already in Pantry/i);
    }
  });

  it('allows moving exactly the full on-hand (the "move everything" case)', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Storage (Epic)',
      quantity: 40, // == on-hand; must succeed, not be rejected by an off-by-one
    });
    expect(result.kind).toBe('write');
    if (result.kind === 'write' && result.proposal.tool === 'move-stock') {
      expect(result.proposal.quantity).toBe(40);
    }
  });

  it('rejects moving more than the source room has on hand', async () => {
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Storage (Epic)',
      quantity: 100,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.error).toBe('invalid input');
      expect(result.detail).toMatch(/Only 40/);
    }
  });

  it('surfaces both options when the destination room name is ambiguous', async () => {
    // "Storage" matches both buildings — resolveRoom throws the ambiguity, which
    // must reach the user as invalid input with the qualified options.
    const result = await buildMoveStockProposal(mockSbForMove(PANTRY_ITEM) as never, ORG_ID, {
      itemId: 'i-1',
      toRoom: 'Storage',
      quantity: 5,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.error).toBe('invalid input');
      expect(result.detail).toMatch(/Storage \(Epic\).*Storage \(Lives\).*which/i);
    }
  });

  it('re-throws a real DB read failure instead of mislabeling it "invalid input"', async () => {
    // inventory_items resolves fine, but the rooms lookup errors (an outage/RLS
    // fault). That must propagate (→ route logs + "temporary failure"), NOT be
    // reported to the user as if they named a bad room.
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'inventory_items') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    maybeSingle: () => Promise.resolve({ data: PANTRY_ITEM, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => Promise.resolve({ data: null, error: { message: 'connection reset' } }),
          }),
        };
      }),
      rpc: vi.fn(),
    };
    await expect(
      buildMoveStockProposal(sb as never, ORG_ID, {
        itemId: 'i-1',
        toRoom: 'Storage (Epic)',
        quantity: 5,
      }),
    ).rejects.toThrow(/connection reset/);
  });
});

describe('buildSoftRemoveItemProposal', () => {
  it('resolves itemName', async () => {
    const sb = mockSbWithItem('i-1', 'Old Stock');
    const result = await buildSoftRemoveItemProposal(sb as never, ORG_ID, {
      itemId: 'i-1',
      reason: 'expired',
    });
    if (result.proposal.tool === 'soft-remove-item') {
      expect(result.proposal.itemName).toBe('Old Stock');
    }
  });
});

describe('buildSnoozeRecProposal', () => {
  it('builds humanLabel with savings', async () => {
    const sb = mockSbWithRec('r-1', 'Bandages', 'Acme', 1200);
    const result = await buildSnoozeRecProposal(sb as never, ORG_ID, {
      recId: 'r-1',
      until: '2026-06-23T00:00:00Z',
    });
    if (result.proposal.tool === 'snooze-rec') {
      expect(result.proposal.humanLabel).toMatch(/Bandages.*Acme/);
      expect(result.proposal.humanLabel).toMatch(/1,200/);
      expect(result.proposal.until).toBe('2026-06-23T00:00:00Z');
    }
  });
});

describe('buildUnsnoozeRecProposal', () => {
  it('builds humanLabel without savings field', async () => {
    const sb = mockSbWithRec('r-1', 'Bandages', 'Acme', 0);
    const result = await buildUnsnoozeRecProposal(sb as never, ORG_ID, { recId: 'r-1' });
    if (result.proposal.tool === 'unsnooze-rec') {
      expect(result.proposal.recId).toBe('r-1');
    }
  });
});

describe('buildDismissRecProposal', () => {
  it('accepts optional note', async () => {
    const sb = mockSbWithRec('r-1', 'Bandages', 'Acme', 0);
    const result = await buildDismissRecProposal(sb as never, ORG_ID, {
      recId: 'r-1',
      note: 'not now',
    });
    if (result.proposal.tool === 'dismiss-rec') {
      expect(result.proposal.note).toBe('not now');
    }
  });
});

describe('buildAcceptRecProposal', () => {
  it('builds the proposal', async () => {
    const sb = mockSbWithRec('r-1', 'Bandages', 'Acme', 1200);
    const result = await buildAcceptRecProposal(sb as never, ORG_ID, { recId: 'r-1' });
    expect(result.proposal.tool).toBe('accept-rec');
  });

  it('carries currentVendor + suggestedVendor + itemId on the proposal', async () => {
    const REC_ID = '11111111-1111-4111-8111-111111111111';
    const ITEM_ID = '22222222-2222-4222-8222-222222222222';

    const fromMock = vi.fn().mockImplementation((table: string) => {
      if (table === 'recommendations') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({
                    data: {
                      id: REC_ID,
                      inventory_item_id: ITEM_ID,
                      inventory_items: { display_name: 'Bandages', primary_vendor: 'Costco' },
                      suggested_vendor: { name: 'Medline' },
                    },
                    error: null,
                  }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });
    const sb = { from: fromMock } as never;

    const result = await buildAcceptRecProposal(sb, 'org-1', { recId: REC_ID });
    expect(result.kind).toBe('write');
    if (result.kind !== 'write' || result.proposal.tool !== 'accept-rec') throw new Error('shape');
    expect(result.proposal.itemId).toBe(ITEM_ID);
    expect(result.proposal.currentVendor).toBe('Costco');
    expect(result.proposal.suggestedVendor).toBe('Medline');
  });
});

describe('buildSetOptimizationModeProposal', () => {
  it('builds the proposal with the new mode', async () => {
    const result = await buildSetOptimizationModeProposal({} as never, ORG_ID, {
      newMode: 'cheapest',
    });
    if (result.proposal.tool === 'set-optimization-mode') {
      expect(result.proposal.newMode).toBe('cheapest');
    }
  });
});

describe('buildConfirmInvoiceProposal', () => {
  it('attaches vendor name + per-line display names to the proposal', async () => {
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'invoices') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi
                    .fn()
                    .mockResolvedValue({ data: { id: 'inv-1', vendor_name: 'Acme' }, error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              in: vi.fn().mockReturnValue({
                is: vi.fn().mockResolvedValue({
                  data: [{ id: 'item-1', display_name: 'Bandages' }],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }),
      rpc: vi.fn(),
    };
    const result = await buildConfirmInvoiceProposal(sb as never, ORG_ID, {
      invoiceId: 'inv-1',
      lines: [{ inventoryItemId: 'item-1', quantity: 6 }],
    });
    if (result.proposal.tool === 'confirm-invoice') {
      expect(result.proposal.vendorName).toBe('Acme');
      expect(result.proposal.lines[0]?.displayName).toBe('Bandages');
      expect(result.proposal.lines[0]?.quantity).toBe(6);
    }
  });

  it('derives each line unitPrice from the invoice parsed_lines', async () => {
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'invoices') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      id: 'inv-1',
                      vendor_name: 'Acme',
                      parsed_lines: [{ description: 'Bandages 4x4', quantity: 6, unit_price: 4.5 }],
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              in: vi.fn().mockReturnValue({
                is: vi.fn().mockResolvedValue({
                  data: [{ id: 'item-1', display_name: 'Bandages' }],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }),
      rpc: vi.fn(),
    };
    const result = await buildConfirmInvoiceProposal(sb as never, ORG_ID, {
      invoiceId: 'inv-1',
      lines: [{ inventoryItemId: 'item-1', quantity: 6 }],
    });
    if (result.proposal.tool === 'confirm-invoice') {
      expect(result.proposal.lines[0]?.unitPrice).toBe(4.5);
    }
  });

  it('rejects when any line references an item not in the org', async () => {
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'invoices') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi
                    .fn()
                    .mockResolvedValue({ data: { id: 'inv-1', vendor_name: 'Acme' }, error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              in: vi.fn().mockReturnValue({
                is: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }),
        };
      }),
      rpc: vi.fn(),
    };
    await expect(
      buildConfirmInvoiceProposal(sb as never, ORG_ID, {
        invoiceId: 'inv-1',
        lines: [{ inventoryItemId: 'item-missing', quantity: 1 }],
      }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('item-missing'),
    });
  });
});

// The duplicate check: from → select → eq(org) → ilike(name) → rows.
function mockSbWithVendors(rows: { id: string }[]) {
  const ilike = vi.fn().mockResolvedValue({ data: rows, error: null });
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ ilike }) }),
    }),
    rpc: vi.fn(),
    _ilike: ilike,
  };
}

describe('buildAddVendorProposal', () => {
  it('returns an add-vendor proposal with name and optional fields', async () => {
    const result = await buildAddVendorProposal(mockSbWithVendors([]) as never, ORG_ID, {
      name: 'Sysco Corp',
      website: 'https://sysco.com',
      tier: 1,
      notes: 'Primary distributor',
    });
    expect(result.kind).toBe('write');
    expect(result.proposal.tool).toBe('add-vendor');
    if (result.proposal.tool === 'add-vendor') {
      expect(result.proposal.name).toBe('Sysco Corp');
      expect(result.proposal.website).toBe('https://sysco.com');
      expect(result.proposal.tier).toBe(1);
      expect(result.proposal.notes).toBe('Primary distributor');
    }
  });

  it('works without optional fields', async () => {
    const result = await buildAddVendorProposal(mockSbWithVendors([]) as never, ORG_ID, {
      name: 'Amazon Business',
    });
    expect(result.proposal.tool).toBe('add-vendor');
    if (result.proposal.tool === 'add-vendor') {
      expect(result.proposal.name).toBe('Amazon Business');
      expect(result.proposal.website).toBeUndefined();
      expect(result.proposal.tier).toBeUndefined();
    }
  });

  // vendors has no per-org name uniqueness, so without this "add Sysco" twice
  // confirmed straight into a duplicate row.
  it('refuses a vendor already in the list (case-insensitive, trimmed)', async () => {
    const sb = mockSbWithVendors([{ id: 'v-1' }]);
    await expect(
      buildAddVendorProposal(sb as never, ORG_ID, { name: '  sysco corp ' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'sysco corp is already in your vendor list',
    });
    expect(sb._ilike).toHaveBeenCalledWith('name', 'sysco corp');
  });
});

describe('buildRemoveVendorProposal', () => {
  it('resolves vendor name from DB and includes it in the proposal', async () => {
    const sb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'v-1', name: 'Sysco Corp' },
                error: null,
              }),
            }),
          }),
        }),
      }),
      rpc: vi.fn(),
    };
    const result = await buildRemoveVendorProposal(sb as never, ORG_ID, { vendorId: 'v-1' });
    expect(result.proposal.tool).toBe('remove-vendor');
    if (result.proposal.tool === 'remove-vendor') {
      expect(result.proposal.vendorId).toBe('v-1');
      expect(result.proposal.vendorName).toBe('Sysco Corp');
    }
  });

  it('throws a "not found" ToolError pointing at list-vendors when no row matches', async () => {
    const sb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          }),
        }),
      }),
      rpc: vi.fn(),
    };
    await expect(
      buildRemoveVendorProposal(sb as never, ORG_ID, { vendorId: 'missing' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('list-vendors'),
    });
  });
});

// Single-item lookup chain: from → select → eq(org) → eq(id) → is(removed_at) → maybeSingle
function mockSbActiveItem(data: { id: string; display_name: string } | null) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            is: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
            }),
          }),
        }),
      }),
    }),
    rpc: vi.fn(),
  };
}

function researchItem(id: string): ItemToResearch {
  return {
    id,
    canonicalItemId: 'c-' + id,
    displayName: 'Item ' + id,
    category: null,
    identifiers: [],
    currentUnitPrice: 10,
    quantityOnHand: 3,
  };
}

describe('buildFindSavingsProposal', () => {
  it('stages a single-item proposal with the resolved name', async () => {
    const sb = mockSbActiveItem({ id: 'i-1', display_name: 'Nitrile Gloves' });
    const result = await buildFindSavingsProposal(sb as never, ORG_ID, { itemId: 'i-1' });
    expect(result.kind).toBe('write');
    if (result.kind === 'write' && result.proposal.tool === 'find-savings') {
      expect(result.proposal.scope).toBe('item');
      if (result.proposal.scope === 'item') {
        expect(result.proposal.itemId).toBe('i-1');
        expect(result.proposal.itemName).toBe('Nitrile Gloves');
      }
    }
  });

  it('rejects a single-item request when the item is missing or removed', async () => {
    const sb = mockSbActiveItem(null);
    await expect(
      buildFindSavingsProposal(sb as never, ORG_ID, { itemId: 'gone' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('search-inventory'),
    });
  });

  it('stages a bulk proposal carrying the real eligible count', async () => {
    const selectItems = vi
      .fn()
      .mockResolvedValue([researchItem('a'), researchItem('b'), researchItem('c')]);
    const result = await buildFindSavingsProposal({} as never, ORG_ID, {}, { selectItems });
    expect(selectItems).toHaveBeenCalledWith(expect.anything(), ORG_ID, {});
    expect(result.kind).toBe('write');
    if (result.kind === 'write' && result.proposal.tool === 'find-savings') {
      expect(result.proposal.scope).toBe('bulk');
      if (result.proposal.scope === 'bulk') {
        expect(result.proposal.eligibleCount).toBe(3);
      }
    }
  });

  it('returns a read result (no confirm) when nothing is eligible for bulk', async () => {
    const selectItems = vi.fn().mockResolvedValue([]);
    const result = await buildFindSavingsProposal({} as never, ORG_ID, {}, { selectItems });
    expect(result.kind).toBe('read');
    if (result.kind === 'read') {
      expect(result.resultCount).toBe(0);
    }
  });
});
