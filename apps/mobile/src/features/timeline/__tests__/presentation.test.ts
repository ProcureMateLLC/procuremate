import type { MobileTimelineEvent } from '@procuremate/shared-types';
import { groupTimelineDates } from '../presentation';

function event(id: string, when: Date): MobileTimelineEvent {
  return {
    id,
    when: when.toISOString(),
    event: 'adjusted',
    source: 'manual',
    item: 'Gloves',
    quantity: 1,
    delta: -1,
    room: null,
    fromRoom: null,
    toRoom: null,
    who: null,
    count: 1,
  };
}

it('groups by the local calendar date and preserves server event order without adding quantities', () => {
  const now = new Date(2026, 8, 15, 12);
  const first = event('a', new Date(2026, 8, 15, 11));
  const second = event('b', new Date(2026, 8, 15, 9));
  const yesterday = event('c', new Date(2026, 8, 14, 23));
  expect(groupTimelineDates([first, second, yesterday], now)).toEqual([
    { title: 'Today', data: [first, second] },
    { title: 'Yesterday', data: [yesterday] },
  ]);
});

it('handles the year boundary and includes the year for older activity', () => {
  const groups = groupTimelineDates(
    [event('yesterday', new Date(2025, 11, 31, 22)), event('older', new Date(2025, 11, 20, 12))],
    new Date(2026, 0, 1, 12),
  );
  expect(groups[0]?.title).toBe('Yesterday');
  expect(groups[1]?.title).toContain('2025');
});
