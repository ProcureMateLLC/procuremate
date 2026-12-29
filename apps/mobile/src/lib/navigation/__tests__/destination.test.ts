import { toRouterHref } from '../destination';
import { parseMobileUrl } from '../deep-link';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '44444444-4444-4444-8444-444444444444';
const REVIEW_ID = '55555555-5555-4555-8555-555555555555';
const RECEIVING_ID = '66666666-6666-4666-8666-666666666666';
const rawTraversalUrls = [
  'https://www.procuremateai.com/requests/../timeline',
  'https://www.procuremateai.com/requests/./timeline',
  'https://www.procuremateai.com/requests/%2e%2e/timeline',
  'https://www.procuremateai.com/requests/%2E%2E/timeline',
  'https://www.procuremateai.com/requests/%2e./timeline',
  'https://www.procuremateai.com/requests/.%2E/timeline',
  'https://www.procuremateai.com/requests\\..\\timeline',
  'https://www.procuremateai.com\\requests\\..\\timeline',
  'procuremate://requests/../timeline',
  'procuremate://requests/%2e%2e/timeline',
  'https://www.procuremateai.com/receiving/../timeline',
  'https://www.procuremateai.com/receiving/%2e%2e/timeline',
  'procuremate://receiving/../timeline',
  'https://www.procuremateai.com/invoices/../timeline',
  'procuremate://invoices/%2e%2e/timeline',
] as const;

const routeCases = [
  {
    path: `inventory/item/${ITEM_ID}`,
    destination: { screen: 'item', itemId: ITEM_ID },
    href: { pathname: `/track/item/${ITEM_ID}` },
  },
  {
    path: `inventory/room/${ROOM_ID}`,
    destination: { screen: 'room', roomId: ROOM_ID },
    href: { pathname: `/track/room/${ROOM_ID}` },
  },
  {
    path: `inventory/review/camera_event/${REVIEW_ID}`,
    destination: { screen: 'review', source: 'camera_event', reviewId: REVIEW_ID },
    href: { pathname: `/track/review/camera_event/${REVIEW_ID}` },
  },
  {
    path: `inventory/review/inference_result/${REVIEW_ID}`,
    destination: { screen: 'review', source: 'inference_result', reviewId: REVIEW_ID },
    href: { pathname: `/track/review/inference_result/${REVIEW_ID}` },
  },
  { path: 'timeline', destination: { screen: 'timeline' }, href: { pathname: '/timeline' } },
  { path: 'reports', destination: { screen: 'reports' }, href: { pathname: '/reports' } },
  {
    path: 'reports/usage',
    destination: { screen: 'report', reportKey: 'usage' },
    href: { pathname: '/reports/usage' },
  },
  {
    path: 'reports/savings',
    destination: { screen: 'report', reportKey: 'savings' },
    href: { pathname: '/reports/savings' },
  },
  {
    path: 'reports/spend',
    destination: { screen: 'report', reportKey: 'spend' },
    href: { pathname: '/reports/spend' },
  },
  {
    path: 'reports/suppliers',
    destination: { screen: 'report', reportKey: 'suppliers' },
    href: { pathname: '/reports/suppliers' },
  },
  { path: 'requests', destination: { screen: 'requests' }, href: { pathname: '/requests' } },
  {
    path: `requests/${ITEM_ID}`,
    destination: { screen: 'request', requestId: ITEM_ID },
    href: { pathname: `/requests/${ITEM_ID}` },
  },
  { path: 'receiving', destination: { screen: 'receiving' }, href: { pathname: '/receiving' } },
  {
    path: `receiving/${RECEIVING_ID}`,
    destination: { screen: 'receiving-detail', receivingId: RECEIVING_ID },
    href: { pathname: `/receiving/${RECEIVING_ID}` },
  },
  { path: 'argus', destination: { screen: 'argus' }, href: { pathname: '/argus' } },
  {
    path: 'notifications',
    destination: { screen: 'notifications' },
    href: { pathname: '/notifications' },
  },
  {
    path: `notifications/${ITEM_ID}`,
    destination: { screen: 'notification', notificationId: ITEM_ID },
    href: { pathname: `/notifications/${ITEM_ID}` },
  },
  { path: 'profile', destination: { screen: 'profile' }, href: { pathname: '/profile' } },
  { path: 'settings', destination: { screen: 'settings' }, href: { pathname: '/settings' } },
  { path: 'invoices', destination: { screen: 'invoices' }, href: { pathname: '/invoices' } },
  {
    path: `invoices/${ITEM_ID}`,
    destination: { screen: 'invoice', invoiceId: ITEM_ID },
    href: { pathname: `/invoices/${ITEM_ID}` },
  },
] as const;

describe('toRouterHref', () => {
  it.each(routeCases)('serializes $path to its exact native route', ({ destination, href }) => {
    expect(toRouterHref(destination)).toEqual(href);
    expect(href.pathname).not.toBe('/more');
  });

  const approvedPrefixes = ['procuremate://', 'https://www.procuremateai.com/'] as const;
  it.each(
    approvedPrefixes.flatMap((prefix) =>
      routeCases.map(
        ({ path, destination, href }) => [`${prefix}${path}`, destination, href] as const,
      ),
    ),
  )('parses and serializes exact approved deep link %s', (url, destination, href) => {
    const parsed = parseMobileUrl(url);
    expect(parsed).toEqual(destination);
    expect(toRouterHref(parsed)).toEqual(href);
  });

  it.each([
    'procuremate://inventory/item/not-a-uuid',
    `procuremate://inventory/item/${ITEM_ID}%2Fextra`,
    `procuremate://inventory/review/unknown/${REVIEW_ID}`,
    'procuremate://reports/unknown',
    'procuremate://timeline?tab=all&tab=moves',
    'procuremate://reports?unknown=1',
    'procuremate://requests?status=open',
    'procuremate://requests/not-a-uuid',
    `procuremate://requests/${ITEM_ID}%2Fextra`,
    'procuremate://receiving?status=open',
    'procuremate://receiving#latest',
    'procuremate://receiving/not-a-uuid',
    `procuremate://receiving/${RECEIVING_ID}/extra`,
    `procuremate://receiving/${RECEIVING_ID}%2Fextra`,
    `procuremate://receiving/${RECEIVING_ID}%5Cextra`,
    'https://www.procuremateai.com/receiving?status=open',
    `https://www.procuremateai.com/receiving/${RECEIVING_ID}#latest`,
    'procuremate://argus?prompt=stock',
    'procuremate://argus#latest',
    'procuremate://argus/thread-id',
    'https://www.procuremateai.com/argus?prompt=stock',
    'https://www.procuremateai.com/argus/thread-id',
    'procuremate://notifications?filter=unread',
    'procuremate://notifications/not-a-uuid',
    `procuremate://notifications/${ITEM_ID}/extra`,
    `procuremate://notifications/${ITEM_ID}%2Fextra`,
    `https://www.procuremateai.com/notifications/${ITEM_ID}#latest`,
    'procuremate://invoices?status=pending',
    'procuremate://invoices/not-a-uuid',
    `procuremate://invoices/${ITEM_ID}/extra`,
    `procuremate://invoices/${ITEM_ID}%2Fextra`,
    `https://www.procuremateai.com/invoices/${ITEM_ID}#latest`,
    'procuremate://open?url=https://evil.example',
    'procuremate:/timeline',
    'procuremate:///timeline',
    `procuremate:///inventory/item/${ITEM_ID}`,
    `procuremate:///inventory/review/camera_event/${REVIEW_ID}`,
    `procuremate:///inventory/review/inference_result/${REVIEW_ID}`,
    'https://procuremateai.com/timeline',
  ])('fails closed for malformed or ambiguous link %s', (url) => {
    expect(parseMobileUrl(url)).toBeNull();
  });

  it.each(rawTraversalUrls)('rejects raw traversal syntax before URL normalization: %s', (url) => {
    expect(parseMobileUrl(url)).toBeNull();
  });

  it.each([
    [{ screen: 'home' }, { pathname: '/home' }],
    [
      { screen: 'track', filter: 'rooms' },
      { pathname: '/track', params: { tab: 'rooms' } },
    ],
    [
      { screen: 'buy', filter: 'orders' },
      { pathname: '/buy', params: { tab: 'orders' } },
    ],
    [{ screen: 'more' }, { pathname: '/more' }],
    [{ screen: 'item', itemId: ITEM_ID }, { pathname: `/track/item/${ITEM_ID}` }],
    [{ screen: 'room', roomId: ROOM_ID }, { pathname: `/track/room/${ROOM_ID}` }],
    [
      { screen: 'review', source: 'camera_event', reviewId: REVIEW_ID },
      { pathname: `/track/review/camera_event/${REVIEW_ID}` },
    ],
    [{ screen: 'timeline' }, { pathname: '/timeline' }],
    [{ screen: 'report', reportKey: 'usage' }, { pathname: '/reports/usage' }],
    [{ screen: 'requests' }, { pathname: '/requests' }],
    [{ screen: 'request', requestId: ITEM_ID }, { pathname: `/requests/${ITEM_ID}` }],
    [{ screen: 'receiving' }, { pathname: '/receiving' }],
    [
      { screen: 'receiving-detail', receivingId: RECEIVING_ID },
      { pathname: `/receiving/${RECEIVING_ID}` },
    ],
    [{ screen: 'argus' }, { pathname: '/argus' }],
    [{ screen: 'notifications' }, { pathname: '/notifications' }],
    [{ screen: 'profile' }, { pathname: '/profile' }],
    [{ screen: 'settings' }, { pathname: '/settings' }],
    [{ screen: 'invoices' }, { pathname: '/invoices' }],
    [{ screen: 'invoice', invoiceId: ITEM_ID }, { pathname: `/invoices/${ITEM_ID}` }],
    [
      { screen: 'notification', notificationId: ITEM_ID },
      { pathname: `/notifications/${ITEM_ID}` },
    ],
    [{ screen: 'recount' }, { pathname: '/track/recount' }],
  ])('serializes valid runtime destination %#', (destination, href) => {
    expect(toRouterHref(destination)).toEqual(href);
  });

  it.each([
    null,
    { screen: 'unknown' },
    { screen: 'home', filter: 'inventory' },
    { screen: 'track', filter: 'all' },
    { screen: 'scan' },
    { screen: 'scan', itemId: 'item-1' },
    { screen: 'buy', filter: 'receive' },
    { screen: 'more', nested: {} },
    { screen: 'item', itemId: '' },
    { screen: 'item', itemId: 'item-1' },
    { screen: 'room', roomId: 'room/1' },
    { screen: 'review', reviewId: 1 },
    { screen: 'review', source: 'other', reviewId: REVIEW_ID },
    { screen: 'requests', requestId: ITEM_ID },
    { screen: 'request' },
    { screen: 'request', requestId: '' },
    { screen: 'request', requestId: `${ITEM_ID}/extra` },
    { screen: 'receiving', receivingId: ITEM_ID },
    { screen: 'receiving-detail' },
    { screen: 'receiving-detail', receivingId: `${ITEM_ID}%2Fextra` },
    { screen: 'argus', threadId: ITEM_ID },
    { screen: 'argus', prompt: 'What needs attention?' },
    { screen: 'reports', reportKey: 'usage' },
    { screen: 'report' },
    { screen: 'report', reportKey: 'custom' },
    { screen: 'notifications', notificationId: ITEM_ID },
    { screen: 'notification' },
    { screen: 'notification', notificationId: `${ITEM_ID}\\extra` },
    { screen: 'invoices', invoiceId: ITEM_ID },
    { screen: 'invoice' },
    { screen: 'invoice', invoiceId: 'https://evil.example' },
    // A room-scoped count is a route param the room detail sets, never a
    // payload field — a payload that tries is dropped whole.
    { screen: 'recount', roomId: ROOM_ID },
    { screen: 'recount', room: ROOM_ID },
  ])('sends malformed runtime payload %# to Home', (destination) => {
    expect(toRouterHref(destination)).toEqual({ pathname: '/home' });
  });
});
