import { describe, expect, it } from 'vitest';
import { buildMobileTimeline, parseMobileTimelineQuery } from '../timeline';

describe('buildMobileTimeline', () => {
  it('normalizes the shared activity result into a complete serializable response', () => {
    expect(
      buildMobileTimeline({
        events: [
          {
            id: 'change-1',
            when: '2026-07-30T12:00:00.000Z',
            event: 'received',
            source: 'delivery',
            item: 'Paper towels',
            quantity: 12,
            delta: 12,
            room: 'Supply',
            who: null,
          },
        ],
        room: 'Supply',
        person: null,
        availablePeople: ['Alex Stone'],
        truncated: true,
      }),
    ).toEqual({
      events: [
        {
          id: 'change-1',
          when: '2026-07-30T12:00:00.000Z',
          event: 'received',
          source: 'delivery',
          item: 'Paper towels',
          quantity: 12,
          delta: 12,
          room: 'Supply',
          fromRoom: null,
          toRoom: null,
          who: null,
          count: 1,
        },
      ],
      matchedRoom: 'Supply',
      matchedPerson: null,
      availableRooms: [],
      availablePeople: ['Alex Stone'],
      truncated: true,
    });
  });
});

describe('parseMobileTimelineQuery', () => {
  it('validates and normalizes supported filters', () => {
    const params = new URLSearchParams({
      item: '  Paper towels  ',
      location: 'Supply',
      person: 'Alex',
      days: '30',
      direction: 'in',
      source: 'deliveries',
    });

    expect(parseMobileTimelineQuery(params)).toEqual({
      item: 'Paper towels',
      location: 'Supply',
      person: 'Alex',
      days: 30,
      direction: 'in',
      source: 'deliveries',
    });
  });

  it.each([
    ['details', 'true'],
    ['days', '0'],
    ['days', '366'],
    ['days', '1.5'],
    ['direction', 'sideways'],
    ['source', 'robot'],
    ['item', ''],
  ])('rejects invalid %s values', (key, value) => {
    expect(() => parseMobileTimelineQuery(new URLSearchParams({ [key]: value }))).toThrow();
  });

  it('requires an explicit opt-in for the richer response', () => {
    expect(parseMobileTimelineQuery(new URLSearchParams('details=1'))).toMatchObject({
      details: '1',
    });
  });
});
