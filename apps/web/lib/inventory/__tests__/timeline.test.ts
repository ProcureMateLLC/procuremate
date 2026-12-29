import { describe, it, expect } from 'vitest';
import {
  type TimelineEvent,
  type TimelineEventType,
  sourceLabel,
  typeLabel,
  isQuiet,
  eventTone,
  pillToneClass,
  headline,
  subtitleParts,
  dayKey,
  groupEventsByDay,
} from '../timeline';

function event(over: Partial<TimelineEvent> & { type: TimelineEventType }): TimelineEvent {
  return {
    id: 'e1',
    at: '2026-06-29T12:00:00.000Z',
    delta: 0,
    before: 0,
    after: 0,
    source: null,
    actorName: null,
    roomName: null,
    note: null,
    flagged: false,
    undoable: false,
    ...over,
  };
}

describe('sourceLabel', () => {
  it('maps known sources and humanizes unknown ones', () => {
    expect(sourceLabel('vendor_delivery')).toBe('Delivery');
    expect(sourceLabel('kitchen_use')).toBe('Kitchen use');
    expect(sourceLabel('mystery_source')).toBe('mystery source');
  });
  it('falls back to Unknown for null', () => {
    expect(sourceLabel(null)).toBe('Unknown');
  });
});

describe('typeLabel', () => {
  it('names the action for each type', () => {
    expect(typeLabel('received')).toBe('Received');
    expect(typeLabel('transfer_in')).toBe('Moved in');
    expect(typeLabel('transfer_out')).toBe('Moved out');
  });
});

describe('eventTone', () => {
  it('positive intake reads in', () => {
    expect(eventTone(event({ type: 'received', delta: 50 }))).toBe('in');
  });
  it('consumption/waste/sample read out', () => {
    expect(eventTone(event({ type: 'consumed', delta: -3 }))).toBe('out');
    expect(eventTone(event({ type: 'waste', delta: -1 }))).toBe('out');
    expect(eventTone(event({ type: 'sample', delta: -1 }))).toBe('out');
  });
  it('transfers read move regardless of direction', () => {
    expect(eventTone(event({ type: 'transfer_in', delta: 5 }))).toBe('move');
    expect(eventTone(event({ type: 'transfer_out', delta: -5 }))).toBe('move');
  });
  it('adjusted follows the sign of the delta', () => {
    expect(eventTone(event({ type: 'adjusted', delta: 4 }))).toBe('in');
    expect(eventTone(event({ type: 'adjusted', delta: -4 }))).toBe('out');
    expect(eventTone(event({ type: 'adjusted', delta: 0 }))).toBe('in');
  });
  it('lifecycle and variance read neutral', () => {
    expect(eventTone(event({ type: 'lifecycle' }))).toBe('neutral');
    expect(eventTone(event({ type: 'variance' }))).toBe('neutral');
  });
});

describe('pillToneClass', () => {
  it('flagged wins as an error pill even on an ordinary type', () => {
    expect(pillToneClass(event({ type: 'consumed', delta: -9, flagged: true }))).toBe(
      'pm-pill is-err',
    );
  });
  it('variance is a warn pill', () => {
    expect(pillToneClass(event({ type: 'variance' }))).toBe('pm-pill is-warn');
  });
  it('ordinary rows stay calm', () => {
    expect(pillToneClass(event({ type: 'received', delta: 50 }))).toBe('pm-pill');
  });
});

describe('isQuiet', () => {
  it('only lifecycle rows are quiet', () => {
    expect(isQuiet(event({ type: 'lifecycle' }))).toBe(true);
    expect(isQuiet(event({ type: 'variance' }))).toBe(false);
    expect(isQuiet(event({ type: 'received', delta: 1 }))).toBe(false);
  });
});

describe('headline', () => {
  it('uses the type label for stock events', () => {
    expect(headline(event({ type: 'received', delta: 50 }))).toBe('Received');
  });
  it('uses the note for lifecycle rows', () => {
    expect(headline(event({ type: 'lifecycle', note: 'Approved by Casey' }))).toBe(
      'Approved by Casey',
    );
  });
  it('falls back to the type label when a lifecycle row has no note', () => {
    expect(headline(event({ type: 'lifecycle', note: '  ' }))).toBe('Status');
  });
});

describe('subtitleParts', () => {
  it('builds "by Maria · Break room" and appends a non-lifecycle note', () => {
    expect(
      subtitleParts(
        event({
          type: 'variance',
          actorName: 'Maria',
          roomName: 'Break room',
          note: 'Expected 50, got 45',
        }),
      ),
    ).toEqual(['by Maria', 'Break room', 'Expected 50, got 45']);
  });
  it('omits the note for lifecycle rows (the note is the headline)', () => {
    expect(
      subtitleParts(event({ type: 'lifecycle', actorName: 'Casey', note: 'Approved by Casey' })),
    ).toEqual(['by Casey']);
  });
  it('drops missing actor and room', () => {
    expect(subtitleParts(event({ type: 'received', delta: 1 }))).toEqual([]);
  });
  it('does not repeat the room when an automatic change already names its camera', () => {
    const base = { type: 'consumed' as const, delta: -1, source: 'camera', roomName: 'Pantry' };
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Pantry 2' } }))).toEqual([]);
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Pantry' } }))).toEqual([]);
    expect(subtitleParts(event({ ...base, automatic: { camera: null } }))).toEqual(['Pantry']);
    expect(subtitleParts(event(base))).toEqual(['Pantry']);
  });
  it('keeps the room when the camera is no longer named for it (moved or renamed)', () => {
    const base = { type: 'consumed' as const, delta: -1, source: 'camera', roomName: 'Pantry' };
    // The camera now sits in another room, or this room was renamed since.
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Supply closet' } }))).toEqual([
      'Pantry',
    ]);
    // A room whose name merely starts the same is a different room.
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Pantry2' } }))).toEqual(['Pantry']);
    // Another room's camera whose name begins with this room's name and a space.
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Pantry Annex' } }))).toEqual([
      'Pantry',
    ]);
    expect(subtitleParts(event({ ...base, automatic: { camera: 'Pantry Annex 2' } }))).toEqual([
      'Pantry',
    ]);
    // A room name with pattern characters is matched literally.
    expect(
      subtitleParts(event({ ...base, roomName: 'Room (A)', automatic: { camera: 'Room (A) 3' } })),
    ).toEqual([]);
    expect(
      subtitleParts(event({ ...base, roomName: 'Room (A)', automatic: { camera: 'Room A 3' } })),
    ).toEqual(['Room (A)']);
    expect(
      subtitleParts(event({ ...base, roomName: 'Pantry 2', automatic: { camera: 'Pantry' } })),
    ).toEqual(['Pantry 2']);
  });
});

describe('groupEventsByDay', () => {
  it('buckets contiguous same-day events and preserves order', () => {
    const events = [
      event({ id: 'a', type: 'received', at: '2026-06-29T18:00:00.000Z' }),
      event({ id: 'b', type: 'consumed', at: '2026-06-29T09:00:00.000Z' }),
      event({ id: 'c', type: 'received', at: '2026-06-28T22:00:00.000Z' }),
    ];
    const groups = groupEventsByDay(events);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.key).toBe(dayKey('2026-06-29T18:00:00.000Z'));
    expect(groups[0]?.events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(groups[1]?.events.map((e) => e.id)).toEqual(['c']);
  });
  it('returns nothing for an empty list', () => {
    expect(groupEventsByDay([])).toEqual([]);
  });
});
