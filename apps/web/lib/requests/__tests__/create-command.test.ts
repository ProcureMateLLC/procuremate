import { beforeEach, expect, it, vi } from 'vitest';
import type { SessionContext } from '@/lib/auth/session';
const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  serviceFrom: vi.fn(),
  rpc: vi.fn(),
  notify: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: mocks.from }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: mocks.serviceFrom, rpc: mocks.rpc }),
}));
vi.mock('@/lib/notifications/write', () => ({ notifyRequestsAsked: mocks.notify }));
vi.mock('@/lib/audit/log', () => ({ audit: mocks.audit }));
import { createRequests } from '../create-command';
const id = '11111111-1111-4111-8111-111111111111';
const roomId = '22222222-2222-4222-8222-222222222222';
const resultId = '33333333-3333-4333-8333-333333333333';
const session: SessionContext = {
  userId: id,
  organizationId: id,
  organizationName: 'Test',
  email: 'alex@test.com',
  vertical: 'other',
  role: 'manager',
};
const input = {
  fromLocationId: id,
  items: [{ productName: 'Gloves', quantity: 4 }],
  note: 'Shift',
};
const result = { requested: 1, skipped: [], noteSaved: true, createdIds: [resultId] };
function query(data: unknown) {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  builder.order.mockReturnValue(builder);
  builder.limit.mockReturnValue(builder);
  return builder;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.serviceFrom.mockReturnValue(query(null));
  mocks.from.mockImplementation((table: string) =>
    query(
      table === 'users'
        ? { name: 'Alex', email: 'alex@test.com', home_location_id: null }
        : table === 'organizations'
          ? { hub_location_id: null }
          : { id: table === 'rooms' ? roomId : id },
    ),
  );
  mocks.rpc.mockResolvedValue({ data: { ...result, replayed: false }, error: null });
  mocks.notify.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
});
it('prepares through scoped existing reads and writes all native lines through one atomic wrapper', async () => {
  expect(await createRequests(session, input, 'key')).toEqual({
    requested: 1,
    skipped: [],
    noteSaved: true,
  });
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
  expect(mocks.rpc).toHaveBeenCalledWith('create_request_basket_idempotent', {
    p_organization: id,
    p_actor: id,
    p_request_id: 'key',
    p_input: input,
    p_lines: [{ roomId, productKey: null, productName: 'Gloves', quantity: 4 }],
    p_skipped: [],
  });
  expect(mocks.notify).toHaveBeenCalledTimes(1);
  expect(mocks.audit).toHaveBeenCalledTimes(1);
});
it('replays a saved receipt without new lookups, requests, or notifications', async () => {
  mocks.serviceFrom.mockReturnValue(query({ committed_by: id, receipt: { input, result } }));
  expect(await createRequests(session, input, 'key')).toEqual({
    requested: 1,
    skipped: [],
    noteSaved: true,
  });
  expect(mocks.from).not.toHaveBeenCalled();
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect(mocks.notify).not.toHaveBeenCalled();
});
it('refuses changed payload or actor on an existing receipt', async () => {
  mocks.serviceFrom.mockReturnValue(query({ committed_by: id, receipt: { input, result } }));
  await expect(createRequests(session, { ...input, note: 'Changed' }, 'key')).rejects.toMatchObject(
    { status: 409 },
  );
  mocks.serviceFrom.mockReturnValue(query({ committed_by: roomId, receipt: { input, result } }));
  await expect(createRequests(session, input, 'key')).rejects.toMatchObject({ status: 409 });
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('does not notify again when a concurrent transaction wins the claim', async () => {
  mocks.rpc.mockResolvedValue({ data: { ...result, replayed: true }, error: null });
  await createRequests(session, input, 'key');
  expect(mocks.notify).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
});
it('returns the confirmed receipt even if post-commit notification delivery fails', async () => {
  mocks.notify.mockRejectedValue(new Error('Notification provider unavailable'));
  expect(await createRequests(session, input, 'key')).toMatchObject({ requested: 1 });
});
it('keeps the existing home-building permission check before new writes', async () => {
  mocks.from.mockImplementation((table: string) =>
    query(table === 'users' ? { home_location_id: roomId } : { id }),
  );
  await expect(createRequests(session, input, 'key')).rejects.toMatchObject({ status: 403 });
  expect(mocks.rpc).not.toHaveBeenCalled();
});

it('treats malformed post-commit receipts as uncertain server failures, never editable validation errors', async () => {
  mocks.rpc.mockResolvedValue({ data: { unexpected: true }, error: null });
  await expect(createRequests(session, input, 'key')).rejects.toMatchObject({
    name: 'Error',
    message: 'Committed request receipt could not be read',
  });
  expect(mocks.notify).not.toHaveBeenCalled();
});
