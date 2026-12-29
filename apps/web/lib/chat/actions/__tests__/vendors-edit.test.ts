import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { editVendor } from '../vendors-edit';
import type { ActionContext } from '../index';
import type * as UpdateVendor from '@/lib/vendor-universe/update-vendor';

// The seam's schema and error classes stay real; only its two IO functions are faked.
vi.mock('@/lib/vendor-universe/update-vendor', async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateVendor>()),
  loadVendorForEdit: vi.fn(),
  updateVendorRow: vi.fn(),
}));

import {
  loadVendorForEdit,
  updateVendorRow,
  VendorUpdateError,
  VendorUpdateFault,
  type VendorEditRow,
} from '@/lib/vendor-universe/update-vendor';

const ACME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

const vendor: VendorEditRow = {
  id: ACME,
  name: 'Supply Co',
  website: 'https://supply.test',
  contact_email: null,
  notes: null,
  trust_score: 80,
  default_lead_days: 3,
  is_default: false,
  tier: 2,
  verify_before_ordering: false,
};

/** A field as the tool-schema converter sees it. */
function field(schema: z.ZodType, key: string): z.ZodType {
  return (schema as unknown as z.ZodObject).shape[key] as z.ZodType;
}
function unwrap(schema: z.ZodType): z.ZodType {
  let inner = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) {
    inner = inner.unwrap() as z.ZodType;
  }
  return inner;
}

/** A client whose `vendors` name lookup (the rename clash check) answers `matches`. */
function makeCtx(matches: { id: string; name: string }[] = []) {
  const chain: Record<string, unknown> = {
    then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
      resolve({ data: matches, error: null }),
  };
  for (const fn of ['select', 'eq', 'ilike'] as const) {
    chain[fn] = vi.fn(() => chain);
  }
  const sb = { from: vi.fn(() => chain), rpc: vi.fn() };
  return { ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext, sb };
}

/** The staged proposal, or a failure if the build did not produce one. */
async function stage(input: Parameters<typeof editVendor.build>[1], ctx = makeCtx().ctx) {
  const result = await editVendor.build(ctx, input);
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadVendorForEdit).mockResolvedValue(vendor);
});

describe('editVendor — the tool', () => {
  // PATCH /api/vendors/[id] gates on hasCapability(..., 'vendor.manage') and
  // nothing else, so the tool must declare exactly that: an adminOnly here
  // would refuse nobody extra today but would drift from the button tomorrow.
  it('is gated exactly like PATCH /api/vendors/[id]', () => {
    expect(editVendor.tool.capability).toBe('vendor.manage');
    expect(editVendor.tool.adminOnly).toBeUndefined();
    expect(editVendor.kind).toBe('vendor.edit');
    expect(editVendor.tool.name).toBe('edit-vendor');
  });

  // The tool-to-JSON-schema shim renders a union and a boolean as an untyped
  // {}, so tier is an int with bounds and the flag is an enum.
  it('keeps every field a type the model can see', () => {
    const input = editVendor.tool.inputSchema;
    expect(unwrap(field(input, 'vendorId'))).toBeInstanceOf(z.ZodString);
    expect(unwrap(field(input, 'tier'))).toBeInstanceOf(z.ZodNumber);
    expect(unwrap(field(input, 'verifyBeforeOrdering'))).toBeInstanceOf(z.ZodEnum);
    expect(unwrap(field(input, 'website'))).toBeInstanceOf(z.ZodString);
  });

  it('keeps the tier bounds the route enforces', () => {
    const input = editVendor.tool.inputSchema;
    expect(input.safeParse({ vendorId: ACME, tier: 4 }).success).toBe(false);
    expect(input.safeParse({ vendorId: ACME, tier: 2.5 }).success).toBe(false);
    expect(input.safeParse({ vendorId: ACME, tier: null }).success).toBe(true);
    expect(input.safeParse({ vendorId: ACME, leadDays: 91 }).success).toBe(false);
    expect(input.safeParse({ vendorId: ACME, website: 'supply.test' }).success).toBe(false);
  });

  // A tampered card must not be able to write a column the tool never offers.
  it('drops any column outside the action’s own fields when it re-validates', () => {
    const parsed = editVendor.payloadSchema.parse({
      vendorId: ACME,
      patch: { trust_score: 5, is_default: true, tier: 3 },
    });
    expect(parsed).toEqual({ vendorId: ACME, patch: { tier: 3 } });
  });
});

describe('editVendor.build', () => {
  it('shows the current value beside the new one for every field it changes', async () => {
    const proposal = await stage({
      vendorId: ACME,
      name: 'Supply Company',
      website: 'https://supply.example',
      tier: 3,
      leadDays: 5,
      notes: 'Net 30',
      contactEmail: 'orders@supply.test',
      verifyBeforeOrdering: 'on',
    });
    expect(proposal.display.title).toBe('Edit Supply Co');
    expect(proposal.display.rows).toEqual([
      { label: 'Name', value: 'Supply Co → Supply Company' },
      { label: 'Website', value: 'https://supply.test → https://supply.example' },
      { label: 'Contact email', value: 'not set → orders@supply.test' },
      { label: 'Note', value: 'not set → Net 30' },
      { label: 'Tier', value: '2 (regional or specialist) → 3 (marketplace)' },
      { label: 'Lead time', value: '3 days → 5 days' },
      { label: 'Verify before ordering', value: 'off → on' },
    ]);
    expect(proposal.payload).toEqual({
      vendorId: ACME,
      patch: {
        name: 'Supply Company',
        website: 'https://supply.example',
        contact_email: 'orders@supply.test',
        notes: 'Net 30',
        tier: 3,
        default_lead_days: 5,
        verify_before_ordering: true,
      },
    });
    expect(proposal.numbers).toBeUndefined();
  });

  it('never writes', async () => {
    await stage({ vendorId: ACME, tier: 3 });
    expect(updateVendorRow).not.toHaveBeenCalled();
  });

  it('reads the vendor scoped to the caller’s org', async () => {
    const { ctx } = makeCtx();
    await stage({ vendorId: ACME, tier: 3 }, ctx);
    expect(loadVendorForEdit).toHaveBeenCalledWith(ctx.sb, 'org-1', ACME);
  });

  it('leaves out a field that already holds the asked value', async () => {
    const proposal = await stage({ vendorId: ACME, tier: 2, leadDays: 7 });
    expect(proposal.display.rows).toEqual([{ label: 'Lead time', value: '3 days → 7 days' }]);
    expect(proposal.payload).toEqual({ vendorId: ACME, patch: { default_lead_days: 7 } });
  });

  it('clears a field asked to be cleared, and says so on the card', async () => {
    const proposal = await stage({ vendorId: ACME, website: null });
    expect(proposal.display.rows).toEqual([
      { label: 'Website', value: 'https://supply.test → not set' },
    ]);
    expect(proposal.payload).toMatchObject({ patch: { website: null } });
  });

  it('treats a blank note as clearing it', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue({ ...vendor, notes: 'Net 30' });
    const proposal = await stage({ vendorId: ACME, notes: '   ' });
    expect(proposal.display.rows).toEqual([{ label: 'Note', value: 'Net 30 → not set' }]);
    expect(proposal.payload).toMatchObject({ patch: { notes: null } });
  });

  it('shortens a long note on the card without shortening what it writes', async () => {
    const long = 'A'.repeat(200);
    const proposal = await stage({ vendorId: ACME, notes: long });
    expect(proposal.display.rows[0]?.value.length).toBeLessThan(80);
    expect(proposal.display.rows[0]?.value).toMatch(/…$/);
    expect(proposal.payload).toMatchObject({ patch: { notes: long } });
  });

  it('refuses when no field was named', async () => {
    await expect(editVendor.build(makeCtx().ctx, { vendorId: ACME })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'Name what to change — the name, website, contact email, note, tier, lead time, or the verify-first flag.',
    });
  });

  it('refuses when every named field already holds that value', async () => {
    await expect(
      editVendor.build(makeCtx().ctx, { vendorId: ACME, tier: 2, leadDays: 3 }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Supply Co already has those values',
    });
  });

  it('points an unknown vendor at list-vendors', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue(null);
    await expect(
      editVendor.build(makeCtx().ctx, { vendorId: UNKNOWN, tier: 1 }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'No vendor with that id — ground the vendorId with list-vendors first.',
    });
  });

  // unique (organization_id, name): the route answers a clash with a 500, so
  // the refusal is raised here, in the model's turn, with the reason.
  it('refuses a rename onto another vendor’s name', async () => {
    const { ctx } = makeCtx([{ id: OTHER, name: 'Acme' }]);
    await expect(editVendor.build(ctx, { vendorId: ACME, name: 'acme' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Acme is already in your vendor list',
    });
  });

  it('allows a rename that only changes the vendor’s own capitalisation', async () => {
    const { ctx } = makeCtx([{ id: ACME, name: 'Supply Co' }]);
    const proposal = await stage({ vendorId: ACME, name: 'SUPPLY CO' }, ctx);
    expect(proposal.display.rows).toEqual([{ label: 'Name', value: 'Supply Co → SUPPLY CO' }]);
  });

  it('does not look for a name clash when the name is not changing', async () => {
    const { ctx, sb } = makeCtx();
    await stage({ vendorId: ACME, tier: 3 }, ctx);
    expect(sb.from).not.toHaveBeenCalled();
  });
});

describe('editVendor.build — the consequence', () => {
  it('says what turning the verify-first flag off means for future orders', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue({ ...vendor, verify_before_ordering: true });
    const proposal = await stage({ vendorId: ACME, verifyBeforeOrdering: 'off' });
    expect(proposal.display.rows).toEqual([{ label: 'Verify before ordering', value: 'on → off' }]);
    expect(proposal.display.consequence).toBe(
      'Clears the “verify first” warning: nothing will prompt anyone to check this seller before ordering from them again.',
    );
  });

  it('warns that an untiered vendor can be flagged again by the next savings sweep', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue({
      ...vendor,
      tier: null,
      verify_before_ordering: true,
    });
    const proposal = await stage({ vendorId: ACME, verifyBeforeOrdering: 'off' });
    expect(proposal.display.consequence).toContain(
      'It has no tier, so the next savings sweep may classify it and turn the warning back on.',
    );
  });

  it('does not promise that a tiered vendor gets re-flagged', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue({ ...vendor, verify_before_ordering: true });
    const proposal = await stage({ vendorId: ACME, verifyBeforeOrdering: 'off' });
    expect(proposal.display.consequence).not.toContain('savings sweep');
  });

  it('says what turning it on means', async () => {
    const proposal = await stage({ vendorId: ACME, verifyBeforeOrdering: 'on' });
    expect(proposal.display.consequence).toBe(
      'Marks this vendor “verify first”: its quotes warn to check the seller before an order goes out.',
    );
  });

  it('warns that a rename leaves invoices printing the old name behind', async () => {
    const proposal = await stage({ vendorId: ACME, name: 'Acme' });
    expect(proposal.display.consequence).toContain('adds a separate vendor');
  });

  it('has none when the rows say everything', async () => {
    const proposal = await stage({ vendorId: ACME, leadDays: 9 });
    expect(proposal.display.consequence).toBeUndefined();
  });
});

describe('editVendor.confirm', () => {
  const payload = { vendorId: ACME, patch: { tier: 3 as const } };

  it('writes through the same seam the route calls', async () => {
    vi.mocked(updateVendorRow).mockResolvedValue({ ...vendor, tier: 3 });
    const { ctx } = makeCtx();
    await editVendor.confirm(ctx, payload);
    expect(updateVendorRow).toHaveBeenCalledWith(ctx.sb, 'org-1', ACME, { tier: 3 });
  });

  // The receipt names what the database actually stored, not what was asked:
  // here the write comes back with tier 2, and the sentence must say so.
  it('reports the stored row, not the payload', async () => {
    vi.mocked(updateVendorRow).mockResolvedValue({ ...vendor, tier: 2, default_lead_days: 9 });
    vi.mocked(loadVendorForEdit).mockResolvedValue({ ...vendor, tier: 3 });
    await expect(editVendor.confirm(makeCtx().ctx, payload)).resolves.toBe(
      '✓ Updated Supply Co — tier is now 2 (regional or specialist), lead time is now 9 days.',
    );
  });

  it('reads the vendor fresh before writing, so a stale card stops here', async () => {
    vi.mocked(loadVendorForEdit).mockResolvedValue(null);
    await expect(editVendor.confirm(makeCtx().ctx, payload)).rejects.toMatchObject({
      category: 'not found',
      detail: 'No vendor with that id — ground the vendorId with list-vendors first.',
    });
    expect(updateVendorRow).not.toHaveBeenCalled();
  });

  it('says a cleared field is cleared', async () => {
    vi.mocked(updateVendorRow).mockResolvedValue({ ...vendor, website: null });
    await expect(
      editVendor.confirm(makeCtx().ctx, { vendorId: ACME, patch: { website: null } }),
    ).resolves.toBe('✓ Updated Supply Co — website is cleared.');
  });

  it('admits when the write changed nothing', async () => {
    vi.mocked(updateVendorRow).mockResolvedValue(vendor);
    await expect(editVendor.confirm(makeCtx().ctx, payload)).resolves.toBe(
      '✓ Supply Co already had those values — nothing changed.',
    );
  });

  it('turns a duplicate name into a sentence instead of a temporary failure', async () => {
    vi.mocked(updateVendorRow).mockRejectedValue(
      new VendorUpdateFault({ code: '23505', message: 'duplicate key value' }),
    );
    await expect(
      editVendor.confirm(makeCtx().ctx, { vendorId: ACME, patch: { name: 'Acme' } }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Acme is already in your vendor list',
    });
  });

  it('turns a vanished row into a not-found', async () => {
    vi.mocked(updateVendorRow).mockRejectedValue(
      new VendorUpdateFault({ code: 'PGRST116', message: 'no rows returned' }),
    );
    await expect(editVendor.confirm(makeCtx().ctx, payload)).rejects.toMatchObject({
      category: 'not found',
      detail: 'No vendor with that id — ground the vendorId with list-vendors first.',
    });
  });

  it('relays the seam’s empty-patch refusal', async () => {
    vi.mocked(updateVendorRow).mockRejectedValue(new VendorUpdateError('Nothing to update'));
    await expect(editVendor.confirm(makeCtx().ctx, payload)).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Nothing to update',
    });
  });

  it('leaves any other fault alone', async () => {
    const fault = new VendorUpdateFault({ code: '42501', message: 'permission denied' });
    vi.mocked(updateVendorRow).mockRejectedValue(fault);
    await expect(editVendor.confirm(makeCtx().ctx, payload)).rejects.toBe(fault);
  });
});
