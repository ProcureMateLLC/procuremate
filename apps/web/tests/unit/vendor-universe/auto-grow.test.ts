import { describe, it, expect, vi, beforeEach } from 'vitest';
import { growVendorFromInvoice } from '@/lib/vendor-universe/auto-grow';

// ---------------------------------------------------------------------------
// Supabase mock
// ---------------------------------------------------------------------------

function makeSupabaseMock({
  existingVendor = null as { id: string; name: string; tier: number | null } | null,
  insertError = null as string | null,
} = {}) {
  const inserted: Record<string, unknown>[] = [];

  const singleChain = {
    single: vi.fn().mockResolvedValue({ data: existingVendor, error: null }),
    maybeSingle: vi.fn().mockResolvedValue({ data: existingVendor, error: null }),
  };

  const insertSelectSingle = {
    single: vi.fn().mockResolvedValue({
      data: insertError ? null : { id: 'new-id', name: 'New Vendor', tier: null },
      error: insertError ? { message: insertError } : null,
    }),
  };

  const insertChain = {
    select: vi.fn().mockReturnValue(insertSelectSingle),
  };

  const selectChain = {
    eq: vi.fn().mockReturnThis(),
    ilike: vi.fn().mockReturnThis(),
    ...singleChain,
  };

  const from = vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation((row) => {
      inserted.push(row);
      return insertChain;
    }),
  });

  return { supabase: { from } as never, inserted };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('growVendorFromInvoice', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns skipped when vendor name is empty', async () => {
    const { supabase } = makeSupabaseMock();
    const result = await growVendorFromInvoice(supabase, 'org-1', 'user-1', '   ');
    expect(result).toEqual({ added: false, skipped: true, vendor: null });
  });

  it('returns skipped when vendor already exists (case-insensitive match)', async () => {
    const existing = { id: 'existing-id', name: 'Sysco', tier: 1 };
    const { supabase } = makeSupabaseMock({ existingVendor: existing });
    const result = await growVendorFromInvoice(supabase, 'org-1', 'user-1', 'sysco');
    expect(result).toEqual({ added: false, skipped: true, vendor: existing });
  });

  it('inserts new vendor with correct discovered_via and verify flags', async () => {
    const { supabase, inserted } = makeSupabaseMock({ existingVendor: null });
    const result = await growVendorFromInvoice(supabase, 'org-1', 'user-1', 'New Vendor Co');

    expect(result.added).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.vendor).not.toBeNull();

    expect(inserted).toHaveLength(1);
    const row = inserted[0] as Record<string, unknown>;
    expect(row.organization_id).toBe('org-1');
    expect(row.created_by).toBe('user-1');
    expect(row.name).toBe('New Vendor Co');
    expect(row.discovered_via).toBe('invoice');
    expect(row.verify_before_ordering).toBe(true);
    // buildVendorInsert normalizes tier to explicit null (vendors.tier is
    // `smallint null` with no default — null and omitted are DB-identical);
    // invoice-grown vendors stay null until classified.
    expect(row.tier).toBeNull();
  });

  it('trims whitespace from vendor name before inserting', async () => {
    const { supabase, inserted } = makeSupabaseMock({ existingVendor: null });
    await growVendorFromInvoice(supabase, 'org-1', 'user-1', '  Trimmed Vendor  ');
    expect((inserted[0] as Record<string, unknown>).name).toBe('Trimmed Vendor');
  });

  it('throws when insert returns a database error', async () => {
    const { supabase } = makeSupabaseMock({
      existingVendor: null,
      insertError: 'duplicate key',
    });
    await expect(growVendorFromInvoice(supabase, 'org-1', 'user-1', 'Some Vendor')).rejects.toThrow(
      'duplicate key',
    );
  });
});
