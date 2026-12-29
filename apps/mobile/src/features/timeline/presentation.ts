import type { MobileTimelineEvent } from '@procuremate/shared-types';

export function groupTimelineDates(events: readonly MobileTimelineEvent[], now = new Date()) {
  const today = now.toDateString();
  const previous = new Date(now);
  previous.setDate(previous.getDate() - 1);
  const groups = new Map<string, { title: string; data: MobileTimelineEvent[] }>();
  for (const event of events) {
    const date = new Date(event.when);
    const key = date.toDateString();
    const title =
      key === today
        ? 'Today'
        : key === previous.toDateString()
          ? 'Yesterday'
          : new Intl.DateTimeFormat('en-US', {
              weekday: 'long',
              month: 'short',
              day: 'numeric',
              ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}),
            }).format(date);
    const group = groups.get(key) ?? { title, data: [] };
    group.data.push(event);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function eventDisplayLabel(event: MobileTimelineEvent['event']): string {
  switch (event) {
    case 'received':
      return 'Received';
    case 'consumed':
      return 'Consumed';
    case 'adjusted':
      return 'Adjusted';
    case 'waste':
      return 'Waste recorded';
    case 'sample':
      return 'Sample recorded';
    case 'moved':
      return 'Moved';
    case 'rearranged':
      return 'Rearranged';
  }
}

export function sourceLabel(source: string | null): string {
  switch (source) {
    case 'camera':
      return 'Camera';
    case 'manual':
      return 'Manual';
    case 'delivery':
    case 'vendor_delivery':
    case 'purchased':
    case 'grant_funded':
    case 'donated':
      return 'Delivery';
    case 'correction':
      return 'Correction';
    case 'move':
      return 'Internal move';
    default:
      return 'Other';
  }
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function formatDelta(delta: number | null, quantity: number): string {
  const value = delta ?? quantity;
  return `${value > 0 ? '+' : ''}${formatNumber(value)}`;
}
