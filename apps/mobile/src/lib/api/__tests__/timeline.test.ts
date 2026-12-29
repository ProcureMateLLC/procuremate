import { loadTimeline, mobileTimelinePageSchema } from '../timeline';

it('serializes timeline filters and forwards cancellation', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(undefined);
  await loadTimeline(
    {
      item: 'gloves',
      location: 'Supply',
      person: 'Alex',
      days: 7,
      direction: 'out',
      source: 'camera',
    },
    { client: { get }, signal },
  );
  expect(get).toHaveBeenCalledWith(
    '/api/mobile/timeline?item=gloves&location=Supply&person=Alex&days=7&direction=out&source=camera&details=1',
    mobileTimelinePageSchema,
    { signal },
  );
});

const legacyPage = {
  events: [
    {
      id: 'change-1',
      when: '2026-07-30T12:00:00.000Z',
      event: 'received',
      source: 'manual',
      item: 'Gloves',
      quantity: 2,
      delta: 2,
      room: null,
      fromRoom: null,
      toRoom: null,
      who: null,
      count: 1,
    },
  ],
  matchedRoom: null,
  matchedPerson: null,
  availableRooms: [],
  availablePeople: [],
  truncated: false,
};

it('accepts an older server response without fabricated detail', () => {
  const parsed = mobileTimelinePageSchema.parse(legacyPage);
  expect(parsed.events[0]?.detail).toBeUndefined();
});

it('accepts unchanged camera observations and keeps unknown balances nullable', () => {
  const rich = {
    ...legacyPage,
    events: [
      {
        ...legacyPage.events[0],
        event: 'rearranged',
        source: 'camera',
        quantity: 0,
        delta: null,
        detail: {
          kind: 'camera_info',
          state: 'count_unchanged',
          before: null,
          after: null,
          unit: null,
          itemId: null,
          roomId: null,
          fromRoomId: null,
          toRoomId: null,
          actorId: null,
          note: null,
          rawChangeIds: [],
          undoOfChangeId: null,
          undoneByChangeId: null,
          undoable: false,
          children: [],
        },
      },
    ],
  };
  expect(mobileTimelinePageSchema.parse(rich)).toEqual(rich);
  expect(() =>
    mobileTimelinePageSchema.parse({
      ...rich,
      events: [{ ...rich.events[0], detail: { ...rich.events[0]?.detail, before: 'unknown' } }],
    }),
  ).toThrow();
});
