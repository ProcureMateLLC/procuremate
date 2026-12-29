import type { MobileNotificationDetail, MobileNotificationsPage } from '@procuremate/shared-types';

import { loadNotificationDetail, loadNotifications, markNotificationsRead } from '../notifications';

const ID = '11111111-1111-4111-8111-111111111111';
const item = {
  id: ID,
  kind: 'request_asked' as const,
  title: 'Alex asked for gloves',
  context: 'Pantry · Harbor',
  createdAt: '2026-08-01T12:00:00.000Z',
  readAt: null,
  action: { kind: 'native' as const, destination: { screen: 'requests' as const } },
};
const page: MobileNotificationsPage = {
  rows: [{ type: 'item', item }],
  unread: 1,
  unreadIds: [ID],
  nextCursor: null,
};
const detail: MobileNotificationDetail = { item };

it('loads exact feed and source-backed detail paths with cancellation', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(detail);
  const client = { get, request: jest.fn() };

  await expect(loadNotifications({ client, signal })).resolves.toEqual(page);
  await expect(loadNotificationDetail(ID, { client, signal })).resolves.toEqual(detail);

  expect(get).toHaveBeenNthCalledWith(1, '/api/mobile/notifications', expect.anything(), {
    signal,
  });
  expect(get).toHaveBeenNthCalledWith(2, `/api/mobile/notifications/${ID}`, expect.anything(), {
    signal,
  });
});

it('loads an older page through a validated cursor query', async () => {
  const get = jest.fn().mockResolvedValue(page);

  await loadNotifications({
    client: { get },
    cursor: { createdAt: '2026-08-01T12:00:00.000Z', id: ID },
  });

  expect(get).toHaveBeenCalledWith(
    `/api/mobile/notifications?before=2026-08-01T12%3A00%3A00.000Z&beforeId=${ID}`,
    expect.anything(),
    { signal: undefined },
  );
});

it('marks a validated, deduplicated batch read and forwards cancellation', async () => {
  const signal = new AbortController().signal;
  const request = jest.fn().mockResolvedValue({ updated: 1 });

  await expect(
    markNotificationsRead([ID, ID], { client: { get: jest.fn(), request }, signal }),
  ).resolves.toEqual({ updated: 1 });

  expect(request).toHaveBeenCalledWith('/api/mobile/notifications/read', expect.anything(), {
    body: { ids: [ID] },
    method: 'POST',
    signal,
  });
});

it('rejects malformed ids locally before making a request', () => {
  const get = jest.fn();
  const request = jest.fn();
  const client = { get, request };

  expect(() => loadNotificationDetail('not-a-uuid', { client })).toThrow();
  expect(() => markNotificationsRead([], { client })).toThrow();
  expect(() => markNotificationsRead(['not-a-uuid'], { client })).toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

it.each([
  { ...page, extra: true },
  { ...page, unread: -1 },
  { ...page, unreadIds: ['not-a-uuid'] },
  { ...page, nextCursor: { createdAt: 'not-a-date', id: ID } },
  {
    ...page,
    rows: [
      {
        type: 'item',
        item: { ...item, action: { kind: 'native', destination: { screen: 'external' } } },
      },
    ],
  },
  { ...page, rows: [{ type: 'more', collapseKey: 'ask:room', count: 0, action: item.action }] },
  {
    ...page,
    rows: [
      {
        type: 'item',
        item: {
          ...item,
          kind: 'camera_offline',
          action: { kind: 'web_handoff', destination: 'settings' },
        },
      },
    ],
  },
])('rejects malformed feed payload %#', async (payload) => {
  const get = jest.fn().mockImplementation((_path, schema) => schema.parseAsync(payload));

  await expect(loadNotifications({ client: { get } })).rejects.toBeTruthy();
});

it('rejects malformed detail and read receipts', async () => {
  const get = jest
    .fn()
    .mockImplementation((_path, schema) =>
      schema.parseAsync({ item: { ...item, unexpected: true } }),
    );
  const request = jest
    .fn()
    .mockImplementation((_path, schema) => schema.parseAsync({ updated: -1 }));
  const client = { get, request };

  await expect(loadNotificationDetail(ID, { client: { get } })).rejects.toBeTruthy();
  await expect(markNotificationsRead([ID], { client })).rejects.toBeTruthy();
});
