import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFileIntakeProposal, confirmFileIntake } from '../file-intake';
import type * as Writes from '../writes';

const addInv = vi.fn().mockResolvedValue({ inserted: 1, unmatched: [] });
// Partial mock: only the write is stubbed. resolveConfirmedRoom stays real so
// the org-scoped room check still runs against the fake client below.
vi.mock('@/lib/chat/tools/writes', async (importOriginal) => ({
  ...(await importOriginal<typeof Writes>()),
  confirmAddInventory: addInv,
}));

function fakeSupabase(
  insertedId = 'inv-1',
  room: { id: string; name: string } | null = { id: 'r-1', name: 'Pantry' },
) {
  const insert = vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue({
      single: vi.fn().mockResolvedValue({ data: { id: insertedId }, error: null }),
    }),
  });
  // The rooms lookup validates the confirmed room (PM-168).
  const roomsSelect = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({ data: room, error: null }),
      }),
    }),
  });
  const storage = {
    from: vi.fn().mockReturnValue({
      download: vi.fn().mockResolvedValue({
        data: { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)) },
        error: null,
      }),
      upload: vi.fn().mockResolvedValue({ error: null }),
      createSignedUrl: vi
        .fn()
        .mockResolvedValue({ data: { signedUrl: 'https://s/x' }, error: null }),
    }),
  };
  return {
    from: vi.fn((table: string) => (table === 'rooms' ? { select: roomsSelect } : { insert })),
    storage,
    _insert: insert,
  };
}

const baseProposal = {
  tool: 'file-intake' as const,
  attachment: { path: 'org/o/x.pdf', mime: 'application/pdf', name: 'x.pdf' },
  detected: 'invoice' as const,
  summary: { vendorName: 'Acme', date: '2026-06-12', total: 10, lineItemCount: 1 },
  lines: [{ inventoryItemId: '', displayName: 'Beans', quantity: 2, unitPrice: 5 }],
  available: ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'] as const,
  suggested: ['create-invoice'] as const,
};

describe('buildFileIntakeProposal', () => {
  it('an invoice detection suggests create-invoice and offers all actions', () => {
    const p = buildFileIntakeProposal(
      { path: 'org/o/x.pdf', mime: 'application/pdf', name: 'x.pdf' },
      {
        detected: 'invoice',
        vendorName: 'Acme',
        date: '2026-06-12',
        total: 342.18,
        lines: [{ description: 'Beans', quantity: 4, unit_price: 2, amount: 8 }],
      },
    );
    expect(p.tool).toBe('file-intake');
    expect(p.detected).toBe('invoice');
    expect(p.available).toEqual(
      expect.arrayContaining(['create-invoice', 'save-receipt', 'add-inventory', 'ignore']),
    );
    expect(p.suggested).toContain('create-invoice');
    expect(p.summary.lineItemCount).toBe(1);
    expect(p.lines).toHaveLength(1);
  });

  it('an unknown file offers only ignore', () => {
    const p = buildFileIntakeProposal(
      { path: 'org/o/x.png', mime: 'image/png', name: 'x.png' },
      { detected: 'unknown' },
    );
    expect(p.available).toEqual(['ignore']);
    expect(p.suggested).toEqual([]);
    expect(p.lines).toBeNull();
  });
});

describe('confirmFileIntake', () => {
  beforeEach(() => addInv.mockClear());

  it('ignore writes nothing', async () => {
    const sb = fakeSupabase();
    const r = await confirmFileIntake(
      sb as never,
      sb as never,
      'o',
      'u',
      'food_bank',
      baseProposal as never,
      ['ignore'],
    );
    expect(sb._insert).not.toHaveBeenCalled();
    expect(addInv).not.toHaveBeenCalled();
    expect(r).toEqual({ invoiceId: null, appliedInventory: false });
  });

  it('save-receipt inserts a receipt row and applies inventory', async () => {
    const sb = fakeSupabase();
    const r = await confirmFileIntake(
      sb as never,
      sb as never,
      'o',
      'u',
      'food_bank',
      baseProposal as never,
      ['save-receipt'],
      'r-1',
    );
    expect(sb._insert).toHaveBeenCalledTimes(1);
    expect(sb._insert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'receipt', review_status: 'approved' }),
    );
    expect(addInv).toHaveBeenCalledTimes(1);
    expect(addInv).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'o',
      'food_bank',
      expect.objectContaining({ roomId: 'r-1', roomName: 'Pantry' }),
    );
    expect(r.appliedInventory).toBe(true);
    expect(r.invoiceId).toBe('inv-1');
  });

  // Both room refusals are ToolErrors so the failed receipt shows the guidance
  // ("pick a room") rather than the bare 'invalid input' category.
  it('refuses to apply inventory without a confirmed room (PM-168)', async () => {
    const sb = fakeSupabase();
    await expect(
      confirmFileIntake(sb as never, sb as never, 'o', 'u', 'food_bank', baseProposal as never, [
        'save-receipt',
      ]),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/pick a room/i),
    });
    // Clean failure: no inventory applied, no invoice row orphaned.
    expect(addInv).not.toHaveBeenCalled();
    expect(sb._insert).not.toHaveBeenCalled();
  });

  it('refuses a confirmed room that is not in this workspace', async () => {
    const sb = fakeSupabase('inv-1', null);
    await expect(
      confirmFileIntake(
        sb as never,
        sb as never,
        'o',
        'u',
        'food_bank',
        baseProposal as never,
        ['save-receipt'],
        'r-ghost',
      ),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/room does not exist/i),
    });
    expect(addInv).not.toHaveBeenCalled();
    expect(sb._insert).not.toHaveBeenCalled();
  });

  it('create-invoice + add-inventory inserts an approved invoice and applies inventory', async () => {
    const sb = fakeSupabase();
    const r = await confirmFileIntake(
      sb as never,
      sb as never,
      'o',
      'u',
      'food_bank',
      baseProposal as never,
      ['create-invoice', 'add-inventory'],
      'r-1',
    );
    expect(sb._insert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'invoice', review_status: 'approved' }),
    );
    expect(addInv).toHaveBeenCalledTimes(1);
    expect(r.appliedInventory).toBe(true);
  });

  it('create-invoice alone inserts a pending invoice and does NOT apply inventory', async () => {
    const sb = fakeSupabase();
    const r = await confirmFileIntake(
      sb as never,
      sb as never,
      'o',
      'u',
      'food_bank',
      baseProposal as never,
      ['create-invoice'],
    );
    expect(sb._insert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'invoice', review_status: 'pending' }),
    );
    expect(addInv).not.toHaveBeenCalled();
    expect(r.appliedInventory).toBe(false);
  });
});
