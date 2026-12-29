import type { MobileRequestDetail, MobileRequestsPage } from '@procuremate/shared-types';

import {
  approveRequest,
  createRequest,
  declineRequest,
  loadRequestDetail,
  loadRequests,
  receiveRequest,
  sendRequest,
} from '../requests';

const requestId = '11111111-1111-4111-8111-111111111111';
const roomId = '22222222-2222-4222-8222-222222222222';
const buildingId = '33333333-3333-4333-8333-333333333333';

const page: MobileRequestsPage = {
  waiting: 1,
  items: [
    {
      id: requestId,
      productName: 'Gloves',
      destination: 'Harbor · Pantry',
      requestedQuantity: 4,
      requestedBy: 'Alex Stone',
      requestedAt: '2026-07-31T12:00:00.000Z',
      status: 'requested',
      coverage: { available: 8, shortfall: 0 },
      allowedActions: ['approve', 'decline'],
      denialReason: null,
      receivedQuantity: null,
    },
  ],
  compose: { sources: [], defaultSourceId: null, usuals: [], catalog: [] },
};

const detail: MobileRequestDetail = {
  request: page.items[0]!,
  note: 'Needed for the evening shift',
  isFreeform: false,
  destination: {
    roomId,
    roomName: 'Pantry',
    buildingId,
    buildingName: 'Harbor',
  },
  lifecycle: { decidedAt: null, sentAt: null, receivedAt: null },
};

it('loads the exact list and detail routes with cancellation', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(detail);
  const client = { get };

  await expect(loadRequests({ client, signal })).resolves.toEqual(page);
  await expect(loadRequestDetail(requestId, { client, signal })).resolves.toEqual(detail);

  expect(get).toHaveBeenNthCalledWith(1, '/api/mobile/requests', expect.anything(), { signal });
  expect(get).toHaveBeenNthCalledWith(2, `/api/mobile/requests/${requestId}`, expect.anything(), {
    signal,
  });
});

it('fails closed for an invalid detail ID before making a request', () => {
  const get = jest.fn();

  expect(() => loadRequestDetail('not-a-uuid', { client: { get } })).toThrow();
  expect(get).not.toHaveBeenCalled();
});

it('sends every lifecycle command to one exact route with a stable request key', async () => {
  const client = { post: jest.fn() };
  client.post
    .mockResolvedValueOnce({
      action: 'approve',
      requestId,
      applied: 1,
      requested: 1,
      failed: 0,
    })
    .mockResolvedValueOnce({ action: 'decline', requestId, denied: true })
    .mockResolvedValueOnce({
      action: 'send',
      requestId,
      applied: 1,
      requested: 1,
      failed: 0,
    })
    .mockResolvedValueOnce({ requestId, receivedQuantity: 3, transferId: null });

  await approveRequest(requestId, 'approve-key', client);
  await declineRequest(requestId, 'No stock', 'decline-key', client);
  await sendRequest(requestId, 'send-key', client);
  await receiveRequest(requestId, 3, 'receive-key', client);

  expect(client.post.mock.calls).toEqual([
    [`/api/mobile/requests/${requestId}/approve`, {}, expect.anything(), 'approve-key'],
    [
      `/api/mobile/requests/${requestId}/decline`,
      { reason: 'No stock' },
      expect.anything(),
      'decline-key',
    ],
    [`/api/mobile/requests/${requestId}/send`, {}, expect.anything(), 'send-key'],
    [
      `/api/mobile/requests/${requestId}/receive`,
      { receivedQuantity: 3 },
      expect.anything(),
      'receive-key',
    ],
  ]);
});

it('validates and sends a controlled request basket without identity fields', async () => {
  const client = { post: jest.fn().mockResolvedValue({ requested: 1, skipped: [] }) };
  const input = {
    fromLocationId: buildingId,
    items: [{ productKey: requestId, productName: 'Gloves', quantity: 4 }],
    note: '  Evening shift  ',
  };
  await createRequest(input, 'create-key', client);
  expect(client.post).toHaveBeenCalledWith(
    '/api/mobile/requests',
    { ...input, note: 'Evening shift' },
    expect.anything(),
    'create-key',
  );

  expect(() =>
    createRequest({ ...input, items: [input.items[0]!, input.items[0]!] }, 'duplicate', client),
  ).toThrow(/duplicate request line/i);
});

it.each(['not-a-uuid', '../foreign'])('rejects an invalid command id: %s', (id) => {
  const client = { post: jest.fn() };
  expect(() => approveRequest(id, 'stable-key', client)).toThrow();
  expect(client.post).not.toHaveBeenCalled();
});

it.each([
  { ...page, unexpected: true },
  { ...page, items: [{ ...page.items[0], id: 'not-a-uuid' }] },
  { ...page, items: [{ ...page.items[0], status: 'pending' }] },
  { ...page, items: [{ ...page.items[0], unexpected: true }] },
])('rejects malformed request list payload %#', async (payload) => {
  const get = jest.fn().mockImplementation((_path, schema) => schema.parseAsync(payload));

  await expect(loadRequests({ client: { get } })).rejects.toBeTruthy();
});

it('rejects malformed exact detail payloads', async () => {
  const payload = { ...detail, request: { ...detail.request, allowedActions: ['delete'] } };
  const get = jest.fn().mockImplementation((_path, schema) => schema.parseAsync(payload));

  await expect(loadRequestDetail(requestId, { client: { get } })).rejects.toBeTruthy();
});
