import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  createServiceRoleClient: vi.fn(),
}));

vi.mock('@/lib/audit/log', () => ({ audit: mocks.audit }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.createServiceRoleClient,
}));

import { receiveRequest, RequestDecisionError } from '../commands';

const requestId = '11111111-1111-4111-8111-111111111111';
const roomId = '22222222-2222-4222-8222-222222222222';
const homeLocationId = '33333333-3333-4333-8333-333333333333';
const transferId = '44444444-4444-4444-8444-444444444444';
const session = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  role: 'staff',
  vertical: 'homeless_shelter',
} as const;

function resultBuilder(data: unknown, error: { message: string } | null = null) {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error }),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  return builder;
}

function setup({
  home = homeLocationId,
  requestedBy = session.userId,
  roomLocation = homeLocationId,
  status = 'in_transit',
}: Readonly<{
  home?: string | null;
  requestedBy?: string | null;
  roomLocation?: string | null;
  status?: string;
}> = {}) {
  const user = resultBuilder({
    name: 'Alex Stone',
    email: session.email,
    home_location_id: home,
  });
  const request = resultBuilder({
    id: requestId,
    organization_id: session.organizationId,
    room_id: roomId,
    requested_by: requestedBy,
    status,
    canonical_item_id: '55555555-5555-4555-8555-555555555555',
    rooms: { location_id: roomLocation },
  });
  const client = {
    from: vi.fn((table: string) => (table === 'users' ? user : request)),
  };
  const service = {
    rpc: vi.fn().mockResolvedValue({
      data: {
        id: requestId,
        status: 'received',
        received_quantity: 4,
        transfer_id: transferId,
      },
      error: null,
    }),
  };
  mocks.createServiceRoleClient.mockReturnValue(service);
  return { client, request, service, user };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.audit.mockResolvedValue(undefined);
});

describe('receiveRequest', () => {
  it('derives org, destination room, submitter, and user from the signed-in server scope', async () => {
    const { client, request, service, user } = setup();

    await expect(
      receiveRequest(client as never, session, { requestId, receivedQuantity: 4 }),
    ).resolves.toEqual({ requestId, receivedQuantity: 4, transferId });

    expect(user.eq).toHaveBeenCalledWith('organization_id', session.organizationId);
    expect(request.eq).toHaveBeenCalledWith('organization_id', session.organizationId);
    expect(service.rpc).toHaveBeenCalledWith('receive_request', {
      p_org: session.organizationId,
      p_room_id: roomId,
      p_request: requestId,
      p_received_quantity: 4,
      p_submitter: 'Alex Stone',
      p_received_by: session.userId,
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      session,
      'request_received',
      expect.objectContaining({ target_id: requestId }),
    );
  });

  it('rejects a foreign destination and stale replay before the service-role writer', async () => {
    const foreign = setup({
      requestedBy: 'other-user',
      roomLocation: '66666666-6666-4666-8666-666666666666',
    });
    await expect(
      receiveRequest(foreign.client as never, session, { requestId, receivedQuantity: 4 }),
    ).rejects.toBeInstanceOf(RequestDecisionError);
    expect(foreign.service.rpc).not.toHaveBeenCalled();

    const replay = setup({ status: 'received' });
    await expect(
      receiveRequest(replay.client as never, session, { requestId, receivedQuantity: 4 }),
    ).rejects.toThrow(/not in transit/i);
    expect(replay.service.rpc).not.toHaveBeenCalled();
  });

  it('fails closed when the authoritative RPC receipt is malformed', async () => {
    const { client, service } = setup();
    service.rpc.mockResolvedValueOnce({ data: { status: 'received' }, error: null });

    await expect(
      receiveRequest(client as never, session, { requestId, receivedQuantity: 4 }),
    ).rejects.toThrow();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
