import {
  notificationActionLabel,
  notificationAccessibilityLabel,
  notificationKindLabel,
  notificationTimeLabel,
} from '../presentation';

it.each([
  ['request_asked', 'Request'],
  ['request_answered', 'Request update'],
  ['low_stock', 'Low stock'],
  ['needs_review', 'Needs review'],
  ['camera_offline', 'Camera'],
] as const)('labels %s in plain operational language', (kind, label) => {
  expect(notificationKindLabel(kind)).toBe(label);
  expect(label.toLowerCase()).not.toContain('move');
});

it('formats relative time boundaries without exposing raw timestamps', () => {
  const now = new Date('2026-08-01T12:00:00.000Z');
  expect(notificationTimeLabel('2026-08-01T11:59:45.000Z', now)).toBe('Just now');
  expect(notificationTimeLabel('2026-08-01T11:55:00.000Z', now)).toBe('5m ago');
  expect(notificationTimeLabel('2026-08-01T10:00:00.000Z', now)).toBe('2h ago');
  expect(notificationTimeLabel('2026-07-30T12:00:00.000Z', now)).toBe('Jul 30');
});

it('announces read state, title, context, and time without relying on color', () => {
  expect(
    notificationAccessibilityLabel({
      action: { kind: 'native', destination: { screen: 'requests' } },
      title: 'Alex asked for gloves',
      context: 'Pantry · Harbor',
      createdAt: '2026-08-01T11:55:00.000Z',
      readAt: null,
    }),
  ).toMatch(/^Unread\. Alex asked for gloves\. Pantry · Harbor\..*Open requests$/);
});

it.each([
  [{ kind: 'native', destination: { screen: 'requests' } }, 'Open requests'],
  [{ kind: 'native', destination: { screen: 'track', filter: 'inventory' } }, 'View inventory'],
  [
    { kind: 'native', destination: { screen: 'track', filter: 'needs_review' } },
    'Review detections',
  ],
  [{ kind: 'web_handoff', destination: 'camera' }, 'Manage cameras on the web'],
] as const)('names the exact next action as %s', (action, label) => {
  expect(notificationActionLabel(action)).toBe(label);
});
