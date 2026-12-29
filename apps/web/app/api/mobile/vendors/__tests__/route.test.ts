import type { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  locked: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/vendor-universe/manage-http', () => ({
  createVendor: mocks.create,
  listVendors: mocks.list,
  updateVendor: mocks.update,
  deleteVendor: mocks.remove,
}));
import { GET, POST } from '../route';
import { PATCH, DELETE } from '../[id]/route';
const id = '11111111-1111-4111-8111-111111111111';
const request = (version = String(MOBILE_API_VERSION), key = id) =>
  new Request('http://test/api/mobile/vendors', {
    headers: { 'X-ProcureMate-Mobile-Version': version, 'X-Client-Request-Id': key },
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user' });
  mocks.locked.mockResolvedValue(null);
  mocks.create.mockResolvedValue(new Response('{}'));
  mocks.list.mockResolvedValue(new Response('{}'));
  mocks.update.mockResolvedValue(new Response('{}'));
  mocks.remove.mockResolvedValue(new Response('{}'));
});
it('requires authentication before version checks and does not dispatch unauthenticated work', async () => {
  mocks.session.mockResolvedValue(null);
  expect((await POST(request('0'))).status).toBe(401);
  expect(mocks.create).not.toHaveBeenCalled();
});
it('rejects old app contracts before any supplier access', async () => {
  expect((await GET(request('0'))).status).toBe(409);
  expect(mocks.list).not.toHaveBeenCalled();
});
it('blocks locked writes and missing creation keys', async () => {
  mocks.locked.mockResolvedValue(new Response('{}', { status: 402 }));
  expect((await POST(request())).status).toBe(402);
  mocks.locked.mockResolvedValue(null);
  expect((await POST(request(String(MOBILE_API_VERSION), ''))).status).toBe(422);
  expect(mocks.create).not.toHaveBeenCalled();
});
it('forwards the stable primary-key claim to the shared writer', async () => {
  const req = request();
  await POST(req);
  expect(mocks.create).toHaveBeenCalledWith(req, id);
});
it('rejects invalid update and delete ids before touching the shared writer', async () => {
  const context = { params: Promise.resolve({ id: 'invalid' }) };
  expect((await PATCH(request(), context)).status).toBe(404);
  expect((await DELETE(request(), context)).status).toBe(404);
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
