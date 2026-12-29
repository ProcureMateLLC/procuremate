import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadHubRun: vi.fn(),
  loadPickList: vi.fn(),
  loadRequestComposeSeed: vi.fn(),
  loadWaitingRequestCount: vi.fn(),
  recipientVisibilityFilter: vi.fn(() => 'recipient-filter'),
}));

vi.mock('@/lib/requests/hub-run-load', () => ({
  loadHubRun: mocks.loadHubRun,
  OPEN_STATUSES: ['requested', 'approved', 'in_transit'],
  recipientVisibilityFilter: mocks.recipientVisibilityFilter,
}));
vi.mock('@/lib/requests/pick-list-load', () => ({ loadPickList: mocks.loadPickList }));
vi.mock('@/lib/requests/compose-load', () => ({
  loadRequestComposeSeed: mocks.loadRequestComposeSeed,
}));
vi.mock('@/lib/requests/waiting-count-load', () => ({
  loadWaitingRequestCount: mocks.loadWaitingRequestCount,
}));

import { loadMobileRequestDetail, loadMobileRequests } from '../requests-load';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadHubRun.mockResolvedValue({ groups: [], hubRoomId: null });
  mocks.loadPickList.mockResolvedValue([]);
  mocks.loadRequestComposeSeed.mockResolvedValue({ usuals: [], catalog: [], sources: [] });
  mocks.loadWaitingRequestCount.mockResolvedValue(0);
});

it('scopes, orders, and bounds recent terminal requests and reuses viewer-scoped loaders', async () => {
  const calls: unknown[] = [];
  const terminal = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockImplementation(function (this: typeof terminal, ...args: unknown[]) {
      calls.push(['eq', ...args]);
      return this;
    }),
    in: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue({ data: [], error: null }),
    then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve),
  };
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: { home_location_id: 'location-1' },
      error: null,
    }),
  };
  const sb = {
    from: vi.fn((table: string) => (table === 'users' ? users : terminal)),
  };

  await loadMobileRequests(sb as never, 'org-1', 'user-1');

  expect(calls).toContainEqual(['eq', 'organization_id', 'org-1']);
  expect(terminal.in).toHaveBeenCalledWith('status', ['received', 'denied', 'cancelled']);
  expect(terminal.or).toHaveBeenCalledWith('recipient-filter');
  expect(terminal.order).toHaveBeenCalledWith('updated_at', { ascending: false });
  expect(terminal.limit).toHaveBeenCalledWith(20);
  const viewer = { userId: 'user-1', homeLocationId: 'location-1' };
  expect(mocks.loadHubRun).toHaveBeenCalledWith(sb, 'org-1', viewer);
  expect(mocks.loadPickList).toHaveBeenCalledWith(sb, 'org-1', viewer);
  expect(mocks.loadRequestComposeSeed).toHaveBeenCalledWith(sb, 'org-1', 'user-1');
  expect(mocks.loadWaitingRequestCount).toHaveBeenCalledWith(sb, 'org-1', viewer);
});

it('keeps a terminal request room label when it has no building', async () => {
  const terminal = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue({
      data: [
        {
          id: 'request-1',
          display_name: 'Soap',
          quantity: 2,
          requested_by_name: null,
          created_at: '2026-07-29T12:00:00.000Z',
          status: 'received',
          denial_reason: null,
          received_quantity: 2,
          rooms: { name: 'Pantry', locations: null },
        },
      ],
      error: null,
    }),
    then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve),
  };
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { home_location_id: null }, error: null }),
  };
  const sb = { from: vi.fn((table: string) => (table === 'users' ? users : terminal)) };

  const result = await loadMobileRequests(sb as never, 'org-1', 'user-1');

  expect(result.items[0]).toMatchObject({
    id: 'request-1',
    destination: 'Pantry',
    status: 'received',
    allowedActions: [],
    coverage: null,
  });
});

it('does not turn recipient visibility into lifecycle authority', async () => {
  mocks.loadHubRun.mockResolvedValue({
    hubRoomId: 'hub-1',
    groups: [
      {
        key: 'building-2',
        label: 'North',
        waiting: 1,
        approvableCount: 1,
        oldestRequestedAt: '2026-07-29T12:00:00.000Z',
        lines: [
          {
            source: 'request',
            requestId: 'request-visible',
            productKey: 'soap',
            productName: 'Soap',
            fromItemId: 'item-1',
            toRoomId: 'room-1',
            toRoomName: 'Pantry',
            quantity: 2,
            requestedQuantity: 2,
            hubAvailable: 8,
            shortfall: 0,
            approvable: true,
            requestedBy: 'Alex',
            requestedAt: '2026-07-29T12:00:00.000Z',
          },
        ],
      },
    ],
  });
  const stockRequests = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue({ data: [], error: null }),
    then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
      Promise.resolve({
        data: [{ id: 'request-visible', fulfilling_location_id: 'building-2' }],
        error: null,
      }).then(resolve),
  };
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: { home_location_id: 'building-1' },
      error: null,
    }),
  };
  const sb = { from: vi.fn((table: string) => (table === 'users' ? users : stockRequests)) };

  const result = await loadMobileRequests(sb as never, 'org-1', 'user-1');

  expect(result.items[0]).toMatchObject({ id: 'request-visible', allowedActions: [] });
});

it('loads an exact recipient-scoped terminal detail independently of the recent list', async () => {
  const detail = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: {
        id: '11111111-1111-4111-8111-111111111111',
        canonical_item_id: null,
        display_name: 'Cups',
        quantity: 2,
        requested_by_name: 'Alex Stone',
        created_at: '2026-07-29T12:00:00.000Z',
        status: 'denied',
        denial_reason: 'Use reusable cups.',
        received_quantity: null,
        note: 'Dinner service',
        room_id: '22222222-2222-4222-8222-222222222222',
        fulfilling_location_id: '44444444-4444-4444-8444-444444444444',
        decided_at: '2026-07-29T13:00:00.000Z',
        sent_at: null,
        received_at: null,
        rooms: {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Pantry',
          location_id: '33333333-3333-4333-8333-333333333333',
          locations: { id: '33333333-3333-4333-8333-333333333333', name: 'Harbor' },
        },
      },
      error: null,
    }),
  };
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: { home_location_id: '33333333-3333-4333-8333-333333333333' },
      error: null,
    }),
  };
  const sb = { from: vi.fn((table: string) => (table === 'users' ? users : detail)) };

  const result = await loadMobileRequestDetail(
    sb as never,
    'org-1',
    'user-1',
    '11111111-1111-4111-8111-111111111111',
  );

  expect(detail.eq).toHaveBeenCalledWith('organization_id', 'org-1');
  expect(detail.eq).toHaveBeenCalledWith('id', '11111111-1111-4111-8111-111111111111');
  expect(detail.or).toHaveBeenCalledWith('recipient-filter');
  expect(result).toMatchObject({
    request: {
      id: '11111111-1111-4111-8111-111111111111',
      destination: 'Harbor · Pantry',
      status: 'denied',
      allowedActions: [],
    },
    note: 'Dinner service',
    isFreeform: true,
  });
});

it('returns null for an exact request hidden by organization or recipient scope', async () => {
  const detail = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
  };
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: { home_location_id: '33333333-3333-4333-8333-333333333333' },
      error: null,
    }),
  };
  const sb = { from: vi.fn((table: string) => (table === 'users' ? users : detail)) };

  await expect(
    loadMobileRequestDetail(sb as never, 'org-1', 'user-1', '11111111-1111-4111-8111-111111111111'),
  ).resolves.toBeNull();
});

it.each([
  { data: null, error: null, label: 'missing' },
  { data: null, error: { message: 'user read failed' }, label: 'failed' },
])('fails closed when the scoped request viewer is $label', async ({ data, error }) => {
  const users = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error }),
  };
  const stockRequests = { select: vi.fn() };
  const sb = {
    from: vi.fn((table: string) => (table === 'users' ? users : stockRequests)),
  };

  await expect(loadMobileRequests(sb as never, 'org-1', 'user-1')).rejects.toThrow();
  await expect(
    loadMobileRequestDetail(sb as never, 'org-1', 'user-1', '11111111-1111-4111-8111-111111111111'),
  ).rejects.toThrow();
  expect(stockRequests.select).not.toHaveBeenCalled();
});
