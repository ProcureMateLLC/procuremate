import type { MobileNotificationAction, MobileNotificationKind } from '@procuremate/shared-types';

export function notificationKindLabel(kind: MobileNotificationKind): string {
  switch (kind) {
    case 'request_asked':
      return 'Request';
    case 'request_answered':
      return 'Request update';
    case 'low_stock':
      return 'Low stock';
    case 'needs_review':
      return 'Needs review';
    case 'camera_offline':
      return 'Camera';
  }
}

export function notificationTimeLabel(value: string, now = new Date()): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'Recently';
  const elapsedMinutes = Math.max(0, Math.floor((now.getTime() - timestamp) / 60_000));
  if (elapsedMinutes < 1) return 'Just now';
  if (elapsedMinutes < 60) return `${elapsedMinutes}m ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h ago`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
    new Date(timestamp),
  );
}

export function notificationAccessibilityLabel(
  input: {
    action: MobileNotificationAction;
    title: string;
    context: string | null;
    createdAt: string;
    readAt: string | null;
  },
  actionLabel = notificationActionLabel(input.action),
): string {
  return [
    input.readAt === null ? 'Unread' : 'Read',
    input.title,
    input.context,
    notificationTimeLabel(input.createdAt),
    actionLabel,
  ]
    .filter((part): part is string => part !== null)
    .join('. ');
}

export function notificationActionLabel(action: MobileNotificationAction): string {
  if (action.kind === 'web_handoff') return 'Manage cameras on the web';
  switch (action.destination.screen) {
    case 'request':
      return 'Open request';
    case 'requests':
      return 'Open requests';
    case 'track':
      return action.destination.filter === 'needs_review' ? 'Review detections' : 'View inventory';
    default:
      return 'Open notification';
  }
}
