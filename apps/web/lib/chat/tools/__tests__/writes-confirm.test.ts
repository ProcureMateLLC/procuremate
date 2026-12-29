import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  confirmAdjustQuantity,
  confirmMoveStock,
  confirmSoftRemoveItem,
  confirmSnoozeRec,
  confirmUnsnoozeRec,
  confirmDismissRec,
  confirmAcceptRec,
  confirmSetOptimizationMode,
  confirmAddInventory,
  confirmConfirmInvoice,
  confirmAddVendor,
  confirmRemoveVendor,
  confirmFindSavings,
  findSavingsReceipt,
} from '../writes';
import type { ItemToResearch, ResearchedOffer } from '@/lib/buy-agent/compute';
import { sanitizeToolError, writeFailureMessage } from '@/lib/chat/sanitize';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

function mockRpc() {
  return {
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    from: vi.fn(),
  };
}

describe('confirmAdjustQuantity', () => {
  it('calls apply_inventory_change_v2', async () => {
    const sb = mockRpc();
    await confirmAdjustQuantity(sb as never, {
      tool: 'adjust-quantity',
      itemId: 'i-1',
      itemName: 'Bandages',
      delta: -3,
      reason: 'used',
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'apply_inventory_change_v2',
      expect.objectContaining({ p_item: 'i-1', p_delta: -3 }),
    );
  });
});

describe('confirmMoveStock', () => {
  it('calls apply_transfer with the from-item, destination room, quantity, and manual source', async () => {
    const sb = mockRpc();
    await confirmMoveStock(sb as never, {
      tool: 'move-stock',
      itemId: 'i-1',
      itemName: 'Nitrile Gloves',
      fromRoomName: 'Pantry',
      toRoomId: 'r-store-epic',
      toRoomName: 'Storage (Epic)',
      quantity: 12,
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'apply_transfer',
      expect.objectContaining({
        p_from_item: 'i-1',
        p_to_room_id: 'r-store-epic',
        p_quantity: 12,
        p_source: 'manual',
      }),
    );
  });

  it('throws when the transfer RPC returns an error', async () => {
    const sb = { rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } }) };
    await expect(
      confirmMoveStock(sb as never, {
        tool: 'move-stock',
        itemId: 'i-1',
        itemName: 'Nitrile Gloves',
        fromRoomName: 'Pantry',
        toRoomId: 'r-store-epic',
        toRoomName: 'Storage (Epic)',
        quantity: 12,
      }),
    ).rejects.toThrow(/boom/);
  });
});

describe('confirmSoftRemoveItem', () => {
  it('calls soft_remove_inventory_item', async () => {
    const sb = mockRpc();
    await confirmSoftRemoveItem(sb as never, {
      tool: 'soft-remove-item',
      itemId: 'i-1',
      itemName: 'X',
      reason: 'expired',
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'soft_remove_inventory_item',
      expect.objectContaining({ p_item: 'i-1', p_reason: 'expired' }),
    );
  });
});

describe('confirmSnoozeRec', () => {
  it('calls snooze_recommendation', async () => {
    const sb = mockRpc();
    await confirmSnoozeRec(sb as never, {
      tool: 'snooze-rec',
      recId: 'r-1',
      humanLabel: 'X',
      until: '2026-06-01T00:00:00Z',
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'snooze_recommendation',
      expect.objectContaining({ p_rec: 'r-1', p_until: '2026-06-01T00:00:00Z' }),
    );
  });
});

describe('confirmUnsnoozeRec', () => {
  it('calls unsnooze_recommendation', async () => {
    const sb = mockRpc();
    await confirmUnsnoozeRec(sb as never, {
      tool: 'unsnooze-rec',
      recId: 'r-1',
      humanLabel: 'X',
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'unsnooze_recommendation',
      expect.objectContaining({ p_rec: 'r-1' }),
    );
  });
});

describe('confirmDismissRec', () => {
  const ORG = '0a0a0a0a-0000-4000-8000-000000000001';
  const OTHER_ORG = '0b0b0b0b-0000-4000-8000-000000000002';
  const REC = '11111111-1111-4111-8111-111111111111';

  /**
   * The caller's RLS client: recommendations_select shows only ORG's rows, and
   * the RPC refuses or dismisses as dismiss_recommendation does, flipping the
   * status so a re-read sees what was written.
   */
  function fakeDb(opts: { status?: string; orgId?: string; canAct?: boolean } = {}) {
    const row = { id: REC, organization_id: opts.orgId ?? ORG, status: opts.status ?? 'active' };
    const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
    const from = (table: string) => {
      if (table !== 'recommendations') throw new Error(`unexpected table ${table}`);
      const filters: [string, unknown][] = [];
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters.push([column, value]);
          return query;
        },
        maybeSingle: () => {
          const visible =
            row.organization_id === ORG &&
            filters.every(([c, v]) => (row as Record<string, unknown>)[c] === v);
          return Promise.resolve({ data: visible ? { ...row } : null, error: null });
        },
      };
      return query;
    };
    const rpc = (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn !== 'dismiss_recommendation') throw new Error(`unexpected rpc ${fn}`);
      if (opts.canAct === false) {
        return Promise.resolve({ data: null, error: { message: 'forbidden: capability' } });
      }
      row.status = 'dismissed';
      return Promise.resolve({ data: null, error: null });
    };
    return { sb: { from, rpc } as never, rpcCalls, row };
  }

  const proposal = (note?: string) => ({
    tool: 'dismiss-rec' as const,
    recId: REC,
    humanLabel: 'Nitrile Gloves',
    note,
  });

  // The defect this pins: the Buy board's Dismiss runs the commands seam (it
  // re-reads the rec, treats a repeat as already done and refuses a rec that
  // moved on); the chat card called the bare RPC through a second seam.
  it('dismisses through the same seam as the Buy board, scoped to the caller’s workspace', async () => {
    const db = fakeDb();
    await confirmDismissRec(db.sb, proposal('not now'));
    expect(db.rpcCalls).toEqual([
      { fn: 'dismiss_recommendation', args: { p_rec: REC, p_note: 'not now' } },
    ]);
    expect(db.row.status).toBe('dismissed');
  });

  it('treats an already dismissed rec as done without writing again', async () => {
    const db = fakeDb({ status: 'dismissed' });
    await expect(confirmDismissRec(db.sb, proposal())).resolves.toBeUndefined();
    expect(db.rpcCalls).toEqual([]);
  });

  it.each([
    ['accepted since the card was made', { status: 'accepted' }],
    ['in another workspace', { orgId: OTHER_ORG }],
  ])(
    'refuses a rec %s as changed, never as permission denied, and writes nothing',
    async (_case, opts) => {
      const db = fakeDb(opts);
      const err = await confirmDismissRec(db.sb, proposal()).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).not.toBeNull();
      expect(sanitizeToolError(err)).toBe('not found');
      expect(writeFailureMessage(err)).toBe(
        'That recommendation has changed since this card was made, so ask Argus to prepare it again',
      );
      expect(db.rpcCalls).toEqual([]);
    },
  );

  it('keeps the RPC’s capability refusal as permission denied', async () => {
    const db = fakeDb({ canAct: false });
    const err = await confirmDismissRec(db.sb, proposal()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(sanitizeToolError(err)).toBe('permission denied');
    expect(writeFailureMessage(err)).toBe('permission denied');
  });
});

describe('confirmAcceptRec', () => {
  const ORG = '0a0a0a0a-0000-4000-8000-000000000001';
  const OTHER_ORG = '0b0b0b0b-0000-4000-8000-000000000002';
  const REC = '11111111-1111-4111-8111-111111111111';
  const ITEM = '22222222-2222-4222-8222-222222222222';
  const CANONICAL = '33333333-3333-4333-8333-333333333333';

  interface RecRow {
    id: string;
    organization_id: string;
    status: string;
    inventory_item_id: string;
    canonical_item_id: string | null;
    suggested_unit_price: number | null;
    suggested_vendor: { name: string | null } | null;
    inventory_items: { display_name: string | null; category: string | null } | null;
  }

  const rec = (over: Partial<RecRow> = {}): RecRow => ({
    id: REC,
    organization_id: ORG,
    status: 'active',
    inventory_item_id: ITEM,
    canonical_item_id: CANONICAL,
    suggested_unit_price: 18.5,
    suggested_vendor: { name: 'Medline' },
    inventory_items: { display_name: 'Nitrile Gloves', category: 'PPE' },
    ...over,
  });

  /**
   * The caller's RLS client, faithful enough to judge what was WRITTEN rather
   * than what was called: recommendations_select shows only the caller's org
   * (ORG), the RPC refuses exactly as accept_recommendation (0035) does and
   * flips the status when it accepts, and a spend_events insert is kept.
   */
  function fakeDb(opts: { recs?: RecRow[]; canAct?: boolean; metadataError?: string } = {}) {
    const recs = new Map((opts.recs ?? [rec()]).map((r) => [r.id, { ...r }]));
    const spend: Record<string, unknown>[] = [];
    const rpcCalls: string[] = [];
    const from = (table: string) => {
      if (table === 'spend_events') {
        return {
          insert: (row: Record<string, unknown>) => {
            spend.push(row);
            return Promise.resolve({ data: null, error: null });
          },
        };
      }
      if (table !== 'recommendations') throw new Error(`unexpected table ${table}`);
      const filters: [string, unknown][] = [];
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters.push([column, value]);
          return query;
        },
        maybeSingle: () => {
          const row = [...recs.values()].find(
            (r) =>
              r.organization_id === ORG &&
              filters.every(([c, v]) => (r as unknown as Record<string, unknown>)[c] === v),
          );
          return Promise.resolve({ data: row ? { ...row } : null, error: null });
        },
      };
      return query;
    };
    const rpc = (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push(fn);
      if (fn === 'accept_recommendation') {
        if (opts.canAct === false) {
          return Promise.resolve({ data: null, error: { message: 'forbidden: capability' } });
        }
        const row = recs.get(args.p_rec as string);
        if (row?.organization_id !== ORG || row.status !== 'active') {
          return Promise.resolve({
            data: null,
            error: { message: 'forbidden: rec not active or not in org' },
          });
        }
        row.status = 'accepted';
        return Promise.resolve({ data: null, error: null });
      }
      if (fn === 'update_inventory_metadata') {
        return Promise.resolve({
          data: null,
          error: opts.metadataError ? { message: opts.metadataError } : null,
        });
      }
      throw new Error(`unexpected rpc ${fn}`);
    };
    return { sb: { from, rpc } as never, spend, rpcCalls, recs };
  }

  const proposal = (
    vendors: { currentVendor: string | null; suggestedVendor: string | null } = {
      currentVendor: 'Costco',
      suggestedVendor: 'Medline',
    },
  ) => ({
    tool: 'accept-rec' as const,
    recId: REC,
    humanLabel: 'Nitrile Gloves',
    itemId: ITEM,
    ...vendors,
  });

  // The defect this pins: the Buy board's accept route runs the commands seam,
  // which records the accepted rec as spend; the chat card called the bare RPC,
  // so a rec accepted in Argus never reached the Spend report.
  it('records the accepted rec as spend — the same row the Buy board’s accept writes', async () => {
    const db = fakeDb();
    await confirmAcceptRec(db.sb, proposal());
    expect(db.recs.get(REC)?.status).toBe('accepted');
    expect(db.spend).toEqual([
      {
        organization_id: ORG,
        inventory_item_id: ITEM,
        canonical_item_id: CANONICAL,
        recommendation_id: REC,
        item_name: 'Nitrile Gloves',
        vendor_name: 'Medline',
        category: 'PPE',
        unit_price: 18.5,
        quantity: null,
        amount: 18.5,
        source: 'rec_accepted',
      },
    ]);
  });

  // The seam's replay: a rec someone accepted on the Buy board after this card
  // was staged is already accepted, and its spend was already counted once.
  it('never records a second spend row for a rec that is already accepted', async () => {
    const db = fakeDb({ recs: [rec({ status: 'accepted' })] });
    const result = await confirmAcceptRec(
      db.sb,
      proposal({ currentVendor: 'Medline', suggestedVendor: 'Medline' }),
    );
    expect(result).toEqual({ accepted: true, vendorSet: false });
    expect(db.spend).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });

  it('sets the primary vendor when the suggested vendor differs from the current one', async () => {
    const db = fakeDb();
    const result = await confirmAcceptRec(db.sb, proposal());
    expect(result).toEqual({ accepted: true, vendorSet: true });
    expect(db.rpcCalls).toEqual(['accept_recommendation', 'update_inventory_metadata']);
  });

  it.each([
    { currentVendor: 'Medline', suggestedVendor: 'Medline' },
    { currentVendor: 'Costco', suggestedVendor: null },
  ])('skips the vendor write when there is no vendor change (%o)', async (vendors) => {
    const db = fakeDb();
    const result = await confirmAcceptRec(db.sb, proposal(vendors));
    expect(result).toEqual({ accepted: true, vendorSet: false });
    expect(db.rpcCalls).toEqual(['accept_recommendation']);
  });

  it('returns vendorError when the accept lands but the vendor write fails', async () => {
    const db = fakeDb({ metadataError: 'forbidden: capability' });
    const result = await confirmAcceptRec(db.sb, proposal());
    expect(result).toEqual({
      accepted: true,
      vendorSet: false,
      vendorError: 'forbidden: capability',
    });
    expect(db.spend).toHaveLength(1);
  });

  const refusal = (db: ReturnType<typeof fakeDb>) =>
    confirmAcceptRec(db.sb, proposal()).then(
      () => null,
      (e: unknown) => e,
    );

  // Refusals, pinned by what the failed receipt shows. A rec a coworker changed
  // after the card was staged is not the reader's access: the receipt must say
  // the rec changed (a `not found` the phone answers with "Prepare again"),
  // never "permission denied" (which tells a manager to have their access
  // reviewed and offers no retry).
  it.each([
    ['dismissed since the card was staged', { recs: [rec({ status: 'dismissed' })] }],
    ['snoozed since the card was staged', { recs: [rec({ status: 'snoozed' })] }],
    ['in another workspace', { recs: [rec({ organization_id: OTHER_ORG })] }],
    ['gone', { recs: [] }],
  ])('refuses a rec %s as changed, never as permission denied', async (_case, opts) => {
    const db = fakeDb(opts);
    const err = await refusal(db);
    expect(err).not.toBeNull();
    expect(sanitizeToolError(err)).toBe('not found');
    expect(writeFailureMessage(err)).toBe(
      'That recommendation has changed since this card was made, so ask Argus to prepare it again',
    );
    expect(db.spend).toEqual([]);
    expect(db.rpcCalls).not.toContain('update_inventory_metadata');
  });

  // The one genuine permission refusal — the RPC's own capability check — keeps
  // its category, so the phone still tells the reader to ask about access.
  it('refuses a rec the capability check rejects as permission denied, and writes nothing', async () => {
    const db = fakeDb({ canAct: false });
    const err = await refusal(db);
    expect(sanitizeToolError(err)).toBe('permission denied');
    expect(writeFailureMessage(err)).toBe('permission denied');
    expect(db.spend).toEqual([]);
    expect(db.rpcCalls).toEqual(['accept_recommendation']);
  });
});

describe('confirmSetOptimizationMode', () => {
  it('calls set_org_setting with optimization.default_mode key', async () => {
    const sb = mockRpc();
    await confirmSetOptimizationMode(sb as never, {
      tool: 'set-optimization-mode',
      newMode: 'cheapest',
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'set_org_setting',
      expect.objectContaining({ p_key: 'optimization.default_mode', p_value: 'cheapest' }),
    );
  });
});

describe('confirmAddInventory', () => {
  // Service-role client used by resolveOrCreateCanonical to insert a new
  // canonical on a catalog miss.
  const mockService = (insertId = 'c-new') => ({
    rpc: vi.fn((_name: string, args: Record<string, unknown>) => ({
      single: () =>
        Promise.resolve({
          data: {
            id: insertId,
            canonical_name: args.p_name,
            alt_names: [args.p_alt_name],
            category: args.p_category,
            unit_of_measure: args.p_unit,
          },
          error: null,
        }),
    })),
  });

  it('auto-creates + stocks items not in the catalog instead of rejecting them', async () => {
    const sb = {
      from: vi.fn(
        fakeFrom({
          canonical_items: [
            {
              id: 'c-1',
              canonical_name: 'Bandages',
              alt_names: [],
              category: 'medical',
              unit_of_measure: 'box',
            },
          ],
          canonical_redirects: [],
        }),
      ),
      rpc: vi.fn().mockResolvedValue({ data: 'item-uuid', error: null }),
    };
    const service = mockService();
    const result = await confirmAddInventory(
      sb as never,
      service as never,
      'org-1',
      'medical_clinic',
      {
        tool: 'add-inventory',
        items: [{ name: 'XYZ Unknown Item', quantity: 5, unit: 'each' }],
        roomId: 'r-pantry',
        roomName: 'Pantry',
      },
    );
    // A canonical was resolved atomically (service.rpc), then the item was stocked IN THE
    // CONFIRMED ROOM (PM-168 — never default to Unassigned from chat).
    expect(service.rpc).toHaveBeenCalledWith(
      'resolve_exact_canonical_product',
      expect.objectContaining({ p_expected_catalog: expect.any(Array) }),
    );
    expect(sb.rpc).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({
        p_canonical_item_id: 'c-new',
        p_initial_quantity: 5,
        p_room_id: 'r-pantry',
      }),
    );
    expect(result).toEqual({ inserted: 1, unmatched: [] });
  });

  it('inserts matched items and preserves the unit + auto-assigns the category', async () => {
    const sb = {
      // 'bandage' matches the catalog's alt_names. confirmAddInventory prefetches
      // canonical_redirects ONCE for the whole batch (PM-253) — answer "none
      // configured" so resolveOrCreateCanonical's redirect check is a no-op.
      from: vi.fn(
        fakeFrom({
          canonical_items: [
            {
              id: 'c-1',
              canonical_name: 'Bandages',
              alt_names: ['bandage'],
              category: 'medical',
              unit_of_measure: 'box',
            },
          ],
          canonical_redirects: [],
        }),
      ),
      rpc: vi.fn().mockResolvedValue({ data: 'item-uuid', error: null }),
    };
    const service = mockService();
    const result = await confirmAddInventory(
      sb as never,
      service as never,
      'org-1',
      'medical_clinic',
      {
        tool: 'add-inventory',
        roomId: 'r-pantry',
        roomName: 'Pantry',
        items: [{ name: 'bandage', quantity: 5, unit: 'box' }],
      },
    );
    // Matched against the catalog → no canonical insert.
    expect(service.rpc).not.toHaveBeenCalled();
    expect(sb.rpc).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: 'c-1', p_initial_quantity: 5 }),
    );
    // Unit preserved + category auto-assigned from the canonical.
    expect(sb.rpc).toHaveBeenCalledWith(
      'update_inventory_metadata',
      expect.objectContaining({ p_unit: 'box', p_category: 'medical' }),
    );
    expect(result).toEqual({ inserted: 1, unmatched: [] });
  });

  it('resolves by identifier (NDC) when provided, skipping name match', async () => {
    // Two tables read: canonical_items (vertical fetch) + item_identifiers (lookup).
    const catalog = fakeFrom({
      canonical_items: [
        {
          id: 'c-ndc',
          canonical_name: 'Acetaminophen 500mg',
          alt_names: [],
          category: 'pharmacy',
          unit_of_measure: 'bottle',
        },
      ],
    });
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'canonical_items') return catalog(table);
        // item_identifiers chain prefers the organization's match over curated globals.
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                or: vi.fn().mockReturnValue({
                  order: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      maybeSingle: vi
                        .fn()
                        .mockResolvedValue({ data: { canonical_item_id: 'c-ndc' }, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }),
      rpc: vi.fn().mockResolvedValue({ data: 'item-uuid', error: null }),
    };
    const service = mockService();
    const result = await confirmAddInventory(sb as never, service as never, 'org-1', 'pharmacy', {
      tool: 'add-inventory',
      roomId: 'r-pantry',
      roomName: 'Pantry',
      items: [
        {
          name: 'something-vague',
          quantity: 3,
          unit: 'bottle',
          identifier: { kind: 'ndc', value: '12345-678-90' },
        },
      ],
    });
    expect(sb.rpc).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: 'c-ndc', p_initial_quantity: 3 }),
    );
    expect(result.inserted).toBe(1);
  });

  it('falls back to name resolve/create when an identifier does not resolve', async () => {
    const catalog = fakeFrom({ canonical_items: [] });
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'canonical_items') return catalog(table);
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                or: vi.fn().mockReturnValue({
                  order: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }),
      rpc: vi.fn().mockResolvedValue({ data: 'item-uuid', error: null }),
    };
    const service = mockService();
    const result = await confirmAddInventory(sb as never, service as never, 'org-1', 'pharmacy', {
      tool: 'add-inventory',
      roomId: 'r-pantry',
      roomName: 'Pantry',
      items: [
        {
          name: 'whatever',
          quantity: 1,
          unit: 'each',
          identifier: { kind: 'ndc', value: '99999-999-99' },
        },
      ],
    });
    // Unknown barcode → resolve by name → auto-create canonical → stock it.
    expect(service.rpc).toHaveBeenCalledWith(
      'resolve_exact_canonical_product',
      expect.objectContaining({ p_expected_catalog: expect.any(Array) }),
    );
    expect(sb.rpc).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: 'c-new', p_initial_quantity: 1 }),
    );
    expect(result.inserted).toBe(1);
  });
});

describe('confirmConfirmInvoice', () => {
  it('calls confirm_invoice_parse with lines mapped to snake_case', async () => {
    const sb = mockRpc();
    await confirmConfirmInvoice(sb as never, {
      tool: 'confirm-invoice',
      invoiceId: 'inv-1',
      vendorName: 'Acme',
      lines: [
        { inventoryItemId: 'item-1', displayName: 'Bandages', quantity: 6, unitPrice: 4.5 },
        { inventoryItemId: 'item-2', displayName: 'Gauze', quantity: 3, unitPrice: null },
      ],
    });
    expect(sb.rpc).toHaveBeenCalledWith('confirm_invoice_parse', {
      p_invoice: 'inv-1',
      p_confirmed_lines: [
        { inventory_item_id: 'item-1', quantity: 6 },
        { inventory_item_id: 'item-2', quantity: 3 },
      ],
    });
  });

  it('returns invoiceId so the caller can schedule auto-grow', async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: null, error: null });
    const sb = { rpc: rpcMock } as never;
    const r = await confirmConfirmInvoice(sb, {
      tool: 'confirm-invoice',
      invoiceId: '11111111-1111-4111-8111-111111111111',
      vendorName: 'Costco',
      lines: [
        {
          inventoryItemId: '22222222-2222-4222-8222-222222222222',
          displayName: 'X',
          quantity: 5,
          unitPrice: null,
        },
      ],
    });
    expect(r).toEqual({ invoiceId: '11111111-1111-4111-8111-111111111111' });
  });
});

describe('confirmAddVendor', () => {
  it('inserts vendor with discovered_via=manual and correct fields', async () => {
    const inserted: Record<string, unknown>[] = [];
    const sb = {
      from: vi.fn().mockReturnValue({
        insert: vi.fn().mockImplementation((row: Record<string, unknown>) => {
          inserted.push(row);
          return {
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: { id: 'v-new' }, error: null }),
            }),
          };
        }),
      }),
      rpc: vi.fn(),
    };
    await confirmAddVendor(sb as never, 'org-1', 'u-1', {
      tool: 'add-vendor',
      name: 'Sysco Corp',
      website: 'https://sysco.com',
      tier: 1,
    });
    expect(inserted).toHaveLength(1);
    const row = inserted[0]!;
    expect(row.name).toBe('Sysco Corp');
    expect(row.website).toBe('https://sysco.com');
    expect(row.tier).toBe(1);
    expect(row.discovered_via).toBe('manual');
    expect(row.organization_id).toBe('org-1');
    expect(row.created_by).toBe('u-1');
  });
});

describe('confirmRemoveVendor', () => {
  it('deletes the vendor by id scoped to the org', async () => {
    const eqCalls: string[] = [];
    const sb = {
      from: vi.fn().mockReturnValue({
        delete: vi.fn().mockReturnValue({
          eq: vi.fn().mockImplementation((col: string) => {
            eqCalls.push(col);
            return {
              eq: vi.fn().mockResolvedValue({ error: null }),
            };
          }),
        }),
      }),
      rpc: vi.fn(),
    };
    await confirmRemoveVendor(sb as never, 'org-1', {
      tool: 'remove-vendor',
      vendorId: 'v-1',
      vendorName: 'Sysco Corp',
    });
    expect(eqCalls).toContain('id');
  });

  function sbDeleteError(error: { code: string; message: string }) {
    return {
      from: vi.fn().mockReturnValue({
        delete: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error }) }),
        }),
      }),
      rpc: vi.fn(),
    };
  }

  // recommendations / restock_orders / the Argus tables reference vendors with
  // NO ACTION, so every vendor with history used to fail as "temporary failure".
  it('names the vendor on a foreign-key violation (23503) so the receipt can say why', async () => {
    const sb = sbDeleteError({
      code: '23503',
      message: 'update or delete on table "vendors" violates foreign key constraint',
    });
    await expect(
      confirmRemoveVendor(sb as never, 'org-1', {
        tool: 'remove-vendor',
        vendorId: 'v-1',
        vendorName: 'Sysco Corp',
      }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: "Sysco Corp is on recommendations or orders, so it can't be removed",
    });
  });

  it('still surfaces any other delete error as a plain Error', async () => {
    const sb = sbDeleteError({ code: '42501', message: 'permission denied for table vendors' });
    await expect(
      confirmRemoveVendor(sb as never, 'org-1', {
        tool: 'remove-vendor',
        vendorId: 'v-1',
        vendorName: 'Sysco Corp',
      }),
    ).rejects.toThrow(/permission denied for table vendors/);
  });
});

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
const offer = (): Promise<ResearchedOffer> =>
  Promise.resolve({ vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 });

describe('confirmFindSavings', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('forwards onlyItemId for the single-item scope and returns the run result', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const sb = { rpc: vi.fn().mockResolvedValue({ error: null }), from: vi.fn() };
    const selectItems = vi.fn().mockResolvedValue([researchItem('i-1')]);
    const result = await confirmFindSavings(
      sb as never,
      'org-1',
      { tool: 'find-savings', scope: 'item', itemId: 'i-1', itemName: 'Gloves' },
      { selectItems, research: offer },
    );
    expect(selectItems).toHaveBeenCalledWith(sb, 'org-1', { onlyItemId: 'i-1' });
    expect(result.researched).toBe(1);
    expect(result.created).toBe(1);
  });

  it('selects all eligible items (no onlyItemId) for the bulk scope', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const sb = { rpc: vi.fn().mockResolvedValue({ error: null }), from: vi.fn() };
    const selectItems = vi.fn().mockResolvedValue([researchItem('a'), researchItem('b')]);
    const result = await confirmFindSavings(
      sb as never,
      'org-1',
      { tool: 'find-savings', scope: 'bulk', eligibleCount: 2 },
      { selectItems, research: offer },
    );
    expect(selectItems).toHaveBeenCalledWith(sb, 'org-1', {});
    expect(result.researched).toBe(2);
    expect(result.created).toBe(2);
  });

  it('throws when ANTHROPIC_API_KEY is not configured', async () => {
    const sb = { rpc: vi.fn(), from: vi.fn() };
    const selectItems = vi.fn();
    await expect(
      confirmFindSavings(
        sb as never,
        'org-1',
        { tool: 'find-savings', scope: 'bulk', eligibleCount: 1 },
        { selectItems, research: offer },
      ),
    ).rejects.toThrow(/not configured/i);
    expect(selectItems).not.toHaveBeenCalled();
  });
});

describe('findSavingsReceipt', () => {
  it('single item — found a cheaper vendor', () => {
    const r = findSavingsReceipt(
      { tool: 'find-savings', scope: 'item', itemId: 'i-1', itemName: 'Gloves' },
      { researched: 1, created: 1, skipped: [] },
    );
    expect(r).toMatch(/Gloves/);
    expect(r).toMatch(/found a cheaper vendor/i);
  });

  it('single item — no cheaper vendor', () => {
    const r = findSavingsReceipt(
      { tool: 'find-savings', scope: 'item', itemId: 'i-1', itemName: 'Gloves' },
      { researched: 1, created: 0, skipped: [{ item: 'Gloves', reason: 'no saving' }] },
    );
    expect(r).toMatch(/no cheaper vendor found/i);
  });

  it('bulk — reports researched, created, and skipped counts', () => {
    const r = findSavingsReceipt(
      { tool: 'find-savings', scope: 'bulk', eligibleCount: 5 },
      {
        researched: 5,
        created: 3,
        skipped: [
          { item: 'x', reason: 'a' },
          { item: 'y', reason: 'b' },
        ],
      },
    );
    expect(r).toMatch(/5/);
    expect(r).toMatch(/3/);
    expect(r).toMatch(/2 skipped/);
  });

  it('bulk — no skipped clause when none were skipped', () => {
    const r = findSavingsReceipt(
      { tool: 'find-savings', scope: 'bulk', eligibleCount: 2 },
      { researched: 2, created: 2, skipped: [] },
    );
    expect(r).not.toMatch(/skipped/);
  });
});
