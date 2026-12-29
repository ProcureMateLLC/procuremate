import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  capability: vi.fn(),
  rate: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.client }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.capability }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.rate, rateLimiters: { standard: {} } }));

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import {
  loadVendorForEdit,
  updateVendorRow,
  vendorPatchSchema,
  VendorUpdateError,
  VendorUpdateFault,
  VENDOR_EDIT_COLUMNS,
  type VendorEditRow,
} from '../update-vendor';
import { updateVendor } from '../manage-http';

const ID = '11111111-1111-4111-8111-111111111111';

const row: VendorEditRow = {
  id: ID,
  name: 'Supply Co',
  website: null,
  contact_email: null,
  notes: null,
  trust_score: 80,
  default_lead_days: 3,
  is_default: false,
  tier: null,
  verify_before_ordering: false,
};

/**
 * A `vendors` client recording the whole chain, so a test can prove the write
 * was scoped to the org and asked for the columns both surfaces read back.
 */
function vendorClient(result: { data: unknown; error: unknown }) {
  const seen = {
    table: '',
    update: undefined as Record<string, unknown> | undefined,
    eq: [] as [string, unknown][],
    select: '',
  };
  const chain: Record<string, unknown> = {
    single: () => Promise.resolve(result),
    maybeSingle: () => Promise.resolve(result),
  };
  chain.eq = vi.fn((column: string, value: unknown) => {
    seen.eq.push([column, value]);
    return chain;
  });
  chain.select = vi.fn((columns: string) => {
    seen.select = columns;
    return chain;
  });
  chain.update = vi.fn((values: Record<string, unknown>) => {
    seen.update = values;
    return chain;
  });
  const from = vi.fn((table: string) => {
    seen.table = table;
    return chain;
  });
  return { sb: { from } as unknown as SupabaseClient<Database>, seen, from };
}

describe('vendorPatchSchema', () => {
  // The extraction must carry PATCH /api/vendors/[id]'s validation verbatim —
  // a looser schema would let Argus write what the route refuses.
  it('accepts every column the route accepts', () => {
    expect(
      vendorPatchSchema.safeParse({
        name: 'Acme',
        website: 'https://acme.test',
        contact_email: 'orders@acme.test',
        notes: 'Net 30',
        trust_score: 70,
        default_lead_days: 5,
        is_default: true,
        tier: 2,
        verify_before_ordering: true,
      }).success,
    ).toBe(true);
    expect(vendorPatchSchema.safeParse({}).success).toBe(true);
  });

  it('clears the nullable columns with an explicit null', () => {
    expect(
      vendorPatchSchema.safeParse({ website: null, contact_email: null, notes: null, tier: null })
        .success,
    ).toBe(true);
  });

  it.each([
    ['a website that is not a URL', { website: 'acme.test' }],
    ['a contact that is not an email', { contact_email: 'orders' }],
    ['a tier outside 1-3', { tier: 4 }],
    ['a fractional tier', { tier: 2.5 }],
    ['a lead time beyond 90 days', { default_lead_days: 91 }],
    ['a negative lead time', { default_lead_days: -1 }],
    ['a trust score above 100', { trust_score: 101 }],
    ['an empty name', { name: '' }],
  ])('refuses %s', (_label, patch) => {
    expect(vendorPatchSchema.safeParse(patch).success).toBe(false);
  });
});

describe('updateVendorRow', () => {
  it('writes the patch org-scoped, stamps updated_at, and returns the stored row', async () => {
    const { sb, seen } = vendorClient({ data: { ...row, tier: 3 }, error: null });
    await expect(updateVendorRow(sb, 'org-1', ID, { tier: 3 })).resolves.toEqual({
      ...row,
      tier: 3,
    });
    expect(seen.table).toBe('vendors');
    expect(seen.update).toMatchObject({ tier: 3 });
    expect(typeof seen.update?.updated_at).toBe('string');
    expect(seen.eq).toEqual([
      ['id', ID],
      ['organization_id', 'org-1'],
    ]);
    expect(seen.select).toBe(VENDOR_EDIT_COLUMNS);
  });

  it('clears a column asked to be cleared rather than dropping the key', async () => {
    const { sb, seen } = vendorClient({ data: { ...row, website: null }, error: null });
    await updateVendorRow(sb, 'org-1', ID, { website: null });
    expect(seen.update).toMatchObject({ website: null });
  });

  // Nothing to write must not stamp updated_at on a row nobody changed.
  it('refuses an empty patch before touching the database', async () => {
    const { sb, from } = vendorClient({ data: row, error: null });
    await expect(updateVendorRow(sb, 'org-1', ID, {})).rejects.toBeInstanceOf(VendorUpdateError);
    await expect(updateVendorRow(sb, 'org-1', ID, {})).rejects.toThrow('Nothing to update');
    expect(from).not.toHaveBeenCalled();
  });

  // The fault carries PostgREST's object verbatim so each caller can read its
  // `code` — the route to keep its Sentry tag, the action to say "that name is taken".
  it('wraps a database failure in a fault carrying the original error', async () => {
    const dbError = { code: '23505', message: 'duplicate key value', details: '', hint: '' };
    const { sb } = vendorClient({ data: null, error: dbError });
    await expect(updateVendorRow(sb, 'org-1', ID, { name: 'Taken' })).rejects.toMatchObject({
      dbError,
    });
    await expect(updateVendorRow(sb, 'org-1', ID, { name: 'Taken' })).rejects.toBeInstanceOf(
      VendorUpdateFault,
    );
  });
});

describe('loadVendorForEdit', () => {
  it('reads every editable column, scoped to the org', async () => {
    const { sb, seen } = vendorClient({ data: row, error: null });
    await expect(loadVendorForEdit(sb, 'org-1', ID)).resolves.toEqual(row);
    expect(seen.select).toBe(VENDOR_EDIT_COLUMNS);
    expect(seen.eq).toEqual([
      ['organization_id', 'org-1'],
      ['id', ID],
    ]);
  });

  it('answers null for a vendor that is not this org’s', async () => {
    const { sb } = vendorClient({ data: null, error: null });
    await expect(loadVendorForEdit(sb, 'org-1', ID)).resolves.toBeNull();
  });

  it('throws the read error rather than reporting an absent vendor', async () => {
    const { sb } = vendorClient({ data: null, error: { message: 'boom' } });
    await expect(loadVendorForEdit(sb, 'org-1', ID)).rejects.toThrow('boom');
  });
});

/**
 * PATCH /api/vendors/[id] now delegates to the seam. These pin the behaviour
 * the settings page depends on — the same statuses, messages and response
 * shape it answered before the extraction.
 */
describe('updateVendor (PATCH /api/vendors/[id])', () => {
  const patch = (body: unknown) =>
    new Request(`http://test/api/vendors/${ID}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }) as NextRequest;
  const context = { params: Promise.resolve({ id: ID }) };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.session.mockResolvedValue({ userId: 'user', organizationId: 'org' });
    mocks.capability.mockResolvedValue(true);
    mocks.rate.mockResolvedValue(null);
  });

  it('returns the five columns the settings page reads, and nothing more', async () => {
    const { sb, seen } = vendorClient({
      data: { ...row, default_lead_days: 5, notes: 'Net 30' },
      error: null,
    });
    mocks.client.mockResolvedValue(sb);
    const response = await updateVendor(patch({ default_lead_days: 5 }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        id: ID,
        name: 'Supply Co',
        trust_score: 80,
        default_lead_days: 5,
        is_default: false,
      },
    });
    expect(seen.update).toMatchObject({ default_lead_days: 5 });
  });

  it('answers an empty patch with 400 Nothing to update, before it reaches the database', async () => {
    const response = await updateVendor(patch({}), context);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { message: 'Nothing to update' },
    });
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.capability).not.toHaveBeenCalled();
  });

  it('checks vendor.manage before writing anything', async () => {
    const { sb, from } = vendorClient({ data: row, error: null });
    mocks.client.mockResolvedValue(sb);
    mocks.capability.mockResolvedValue(false);
    const response = await updateVendor(patch({ tier: 2 }), context);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { message: 'You do not have permission to manage vendors' },
    });
    expect(from).not.toHaveBeenCalled();
    expect(mocks.capability).toHaveBeenCalledWith(sb, 'user', 'vendor.manage');
  });

  it('refuses a body the schema rejects with 422', async () => {
    const response = await updateVendor(patch({ tier: 9 }), context);
    expect(response.status).toBe(422);
  });

  it('requires a session', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await updateVendor(patch({ tier: 2 }), context)).status).toBe(401);
  });

  it('keeps a database failure a generic 500, never the raw message', async () => {
    const { sb } = vendorClient({
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
    });
    mocks.client.mockResolvedValue(sb);
    const response = await updateVendor(patch({ name: 'Taken' }), context);
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { message: string; code: string } };
    expect(body.error.code).toBe('internal');
    expect(body.error.message).not.toMatch(/duplicate key/);
  });
});
