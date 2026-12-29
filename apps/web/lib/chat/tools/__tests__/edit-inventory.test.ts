import { describe, it, expect, vi } from 'vitest';
import { buildEditInventoryProposal, confirmEditInventory } from '../writes';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';

function sbWithItem(
  item: {
    display_name: string;
    category: string | null;
    unit: string | null;
    reorder_point: number | null;
    primary_vendor: string | null;
  } | null,
  vendors: { name: string }[] = [],
) {
  return {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'inventory_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: () => ({
                  maybeSingle: () => Promise.resolve({ data: item, error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'vendors') {
        return {
          select: () => ({
            eq: () => ({ ilike: () => Promise.resolve({ data: vendors, error: null }) }),
          }),
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    }),
  } as never;
}

describe('buildEditInventoryProposal', () => {
  it('builds a diff for the changed fields', async () => {
    const sb = sbWithItem({
      display_name: 'Drinking Water',
      category: 'food',
      unit: 'case',
      reorder_point: 20,
      primary_vendor: null,
    });
    const r = await buildEditInventoryProposal(sb, 'org-1', {
      itemId: ITEM_ID,
      displayName: 'Bottled Water',
      reorderPoint: 12,
    });
    if (r.kind !== 'write' || r.proposal.tool !== 'edit-inventory') throw new Error('shape');
    expect(r.proposal.diff.displayName).toEqual({ from: 'Drinking Water', to: 'Bottled Water' });
    expect(r.proposal.diff.reorderPoint).toEqual({ from: 20, to: 12 });
    expect(r.proposal.diff.category).toBeUndefined();
  });

  it('rejects empty patches', async () => {
    const sb = sbWithItem({
      display_name: 'Drinking Water',
      category: 'food',
      unit: 'case',
      reorder_point: 20,
      primary_vendor: null,
    });
    await expect(
      buildEditInventoryProposal(sb, 'org-1', {
        itemId: ITEM_ID,
        displayName: 'Drinking Water', // same as current
      }),
    ).rejects.toThrow(/nothing to change/i);
  });

  it('rejects when the item is missing or soft-removed', async () => {
    const sb = sbWithItem(null);
    await expect(
      buildEditInventoryProposal(sb, 'org-1', { itemId: ITEM_ID, displayName: 'X' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('search-inventory'),
    });
  });

  it('resolves primaryVendor to canonical name (case-corrected)', async () => {
    const sb = sbWithItem(
      {
        display_name: 'Bandages',
        category: 'meds',
        unit: 'box',
        reorder_point: 10,
        primary_vendor: null,
      },
      [{ name: 'Medline' }],
    );
    const r = await buildEditInventoryProposal(sb, 'org-1', {
      itemId: ITEM_ID,
      primaryVendor: 'medline',
    });
    if (r.kind !== 'write' || r.proposal.tool !== 'edit-inventory') throw new Error('shape');
    expect(r.proposal.diff.primaryVendor).toEqual({ from: null, to: 'Medline' });
  });

  it('rejects when primaryVendor has 0 matches in the org universe', async () => {
    const sb = sbWithItem(
      {
        display_name: 'Bandages',
        category: 'meds',
        unit: 'box',
        reorder_point: 10,
        primary_vendor: null,
      },
      [],
    );
    // A ToolError, so the wording reaches the model as `detail` instead of
    // collapsing to "temporary failure".
    await expect(
      buildEditInventoryProposal(sb, 'org-1', { itemId: ITEM_ID, primaryVendor: 'Unknown Co' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/no vendor named "Unknown Co"/i),
    });
  });

  it('rejects when primaryVendor has 2+ matches', async () => {
    const sb = sbWithItem(
      {
        display_name: 'Bandages',
        category: 'meds',
        unit: 'box',
        reorder_point: 10,
        primary_vendor: null,
      },
      [{ name: 'Medline' }, { name: 'Medline Industries' }],
    );
    await expect(
      buildEditInventoryProposal(sb, 'org-1', { itemId: ITEM_ID, primaryVendor: 'medline' }),
    ).rejects.toThrow(/multiple vendors/i);
  });
});

describe('confirmEditInventory', () => {
  it('calls update_inventory_metadata with the resolved patch', async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: null, error: null });
    const sb = { rpc: rpcMock } as never;
    await confirmEditInventory(sb, {
      tool: 'edit-inventory',
      itemId: ITEM_ID,
      itemName: 'Bottled Water',
      diff: {
        displayName: { from: 'Drinking Water', to: 'Bottled Water' },
        reorderPoint: { from: 20, to: 12 },
      },
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'update_inventory_metadata',
      expect.objectContaining({
        p_item: ITEM_ID,
        p_display_name: 'Bottled Water',
        p_reorder_point: 12,
      }),
    );
  });
});
