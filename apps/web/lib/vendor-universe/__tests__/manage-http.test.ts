import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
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
import { createVendor, deleteVendor, listVendors } from '../manage-http';
const id = '11111111-1111-4111-8111-111111111111';
const previous = {
  id,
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
const request = (name = previous.name) =>
  new Request('http://test/api/vendors', {
    method: 'POST',
    body: JSON.stringify({ name }),
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user', organizationId: 'org' });
  mocks.capability.mockResolvedValue(true);
  mocks.rate.mockResolvedValue(null);
});
it('uses an atomic primary-key claim and returns the same scoped supplier after a lost response', async () => {
  const insert = vi.fn().mockReturnValue({
    select: () => ({ single: () => Promise.resolve({ data: null, error: { code: '23505' } }) }),
  });
  const eq = vi.fn();
  const read = { eq, maybeSingle: () => Promise.resolve({ data: previous, error: null }) };
  eq.mockReturnValue(read);
  mocks.client.mockResolvedValue({ from: () => ({ insert, select: () => read }) });
  const response = await createVendor(request(), id);
  expect(response.status).toBe(200);
  expect(insert).toHaveBeenCalledWith(
    expect.objectContaining({ id, organization_id: 'org', name: 'Supply Co' }),
  );
  expect(eq).toHaveBeenCalledWith('id', id);
  expect(eq).toHaveBeenCalledWith('organization_id', 'org');
  expect(await response.json()).toMatchObject({ ok: true, data: { id } });
  expect((await createVendor(request('Changed payload'), id)).status).toBe(409);
});
it('checks vendor.manage before inserting anything', async () => {
  const from = vi.fn();
  mocks.client.mockResolvedValue({ from });
  mocks.capability.mockResolvedValue(false);
  expect((await createVendor(request(), id)).status).toBe(403);
  expect(from).not.toHaveBeenCalled();
});

const deleteRequest = () =>
  new Request(`http://test/api/vendors/${id}`, { method: 'DELETE' }) as NextRequest;
const deleteContext = { params: Promise.resolve({ id }) };
// delete → eq(id) → eq(organization_id) resolves the error.
function clientWhoseDeleteFails(error: { code: string; message: string }) {
  const byOrg = vi.fn().mockResolvedValue({ error });
  const byId = vi.fn().mockReturnValue({ eq: byOrg });
  return { from: () => ({ delete: () => ({ eq: byId }) }) };
}

// recommendations / restock_orders / the Argus tables reference vendors with
// NO ACTION, so a vendor with history refuses a hard delete — a user-facing
// "no", not a server fault worth a 500 and a Sentry issue.
it('answers a foreign-key violation on delete with 409 vendor_in_use', async () => {
  mocks.client.mockResolvedValue(
    clientWhoseDeleteFails({
      code: '23503',
      message: 'update or delete on table "vendors" violates foreign key constraint',
    }),
  );
  const response = await deleteVendor(deleteRequest(), deleteContext);
  expect(response.status).toBe(409);
  const body = (await response.json()) as { ok: boolean; error: { code: string; message: string } };
  expect(body).toMatchObject({ ok: false, error: { code: 'vendor_in_use' } });
  expect(body.error.message).toMatch(/recommendations or orders/);
});

it('still treats any other delete error as internal', async () => {
  mocks.client.mockResolvedValue(
    clientWhoseDeleteFails({ code: '42501', message: 'permission denied for table vendors' }),
  );
  const response = await deleteVendor(deleteRequest(), deleteContext);
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'internal' } });
});

it('filters supplier names before pagination and keeps the organization boundary', async () => {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    ilike: vi.fn(),
    order: vi.fn(),
    range: vi.fn().mockResolvedValue({ data: [previous], count: 1, error: null }),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.ilike.mockReturnValue(query);
  query.order.mockReturnValue(query);
  mocks.client.mockResolvedValue({ from: () => query });
  const response = await listVendors(
    new NextRequest('http://test/api/mobile/vendors?q=50%25_gloves&offset=30&limit=30'),
  );
  expect(query.eq).toHaveBeenCalledWith('organization_id', 'org');
  expect(query.ilike).toHaveBeenCalledWith('name', '%50\\%\\_gloves%');
  expect(query.range).toHaveBeenCalledWith(30, 59);
  expect(await response.json()).toMatchObject({ ok: true, data: { total: 1, offset: 30 } });
});
