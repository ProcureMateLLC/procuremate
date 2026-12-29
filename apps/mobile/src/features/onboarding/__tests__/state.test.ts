import {
  canContinueFacility,
  createOnboardingDraftStore,
  createSerializedDraftWriter,
  initialOnboardingDraft,
  reduceOnboardingDraft,
} from '../state';
import { onboardingDraftSchema } from '../schema';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: jest.fn(async (key: string) => values.get(key) ?? null),
    removeItem: jest.fn(async (key: string) => {
      values.delete(key);
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  };
}

describe('onboarding draft v2', () => {
  it('starts at version 2 with one prefilled building', () => {
    expect(initialOnboardingDraft.version).toBe(2);
    expect(initialOnboardingDraft.buildings).toEqual([{ name: 'Main building', rooms: [] }]);
  });

  it('adds a room to the right building', () => {
    const next = reduceOnboardingDraft(initialOnboardingDraft, {
      type: 'TOGGLE_ROOM',
      building: 'Main building',
      name: 'Supply room',
    });
    expect(next.buildings[0]?.rooms).toEqual(['Supply room']);
  });

  it('toggles a room back off', () => {
    const on = reduceOnboardingDraft(initialOnboardingDraft, {
      type: 'TOGGLE_ROOM',
      building: 'Main building',
      name: 'Supply room',
    });
    const off = reduceOnboardingDraft(on, {
      type: 'TOGGLE_ROOM',
      building: 'Main building',
      name: 'Supply room',
    });
    expect(off.buildings[0]?.rooms).toEqual([]);
  });

  it('rejects a v1 draft so it is discarded rather than migrated', () => {
    const v1 = {
      version: 1,
      step: 'facility',
      facilityTypeId: null,
      facilityName: '',
      dailyVolume: '',
      selectedLocations: [],
      customLocations: [],
    };
    expect(onboardingDraftSchema.safeParse(v1).success).toBe(false);
  });
});

it('rejects incomplete or wildly stale onboarding draft shapes', () => {
  expect(onboardingDraftSchema.safeParse({ facilityType: 'nursing_home' }).success).toBe(false);
  expect(onboardingDraftSchema.safeParse({ ...initialOnboardingDraft, version: 999 }).success).toBe(
    false,
  );
});

it('adds a custom room to a named building via ADD_ROOM, deduplicating case-insensitively', () => {
  const withPantry = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'ADD_ROOM',
    building: 'Main building',
    name: '  Main   Pantry  ',
  });
  const duplicate = reduceOnboardingDraft(withPantry, {
    type: 'ADD_ROOM',
    building: 'Main building',
    name: 'main pantry',
  });

  expect(duplicate.buildings[0]?.rooms).toEqual(['Main Pantry']);
});

it('replaces the whole building list via SET_BUILDINGS, preserving each room list', () => {
  const withRoom = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'TOGGLE_ROOM',
    building: 'Main building',
    name: 'Supply room',
  });
  const renamed = reduceOnboardingDraft(withRoom, {
    type: 'SET_BUILDINGS',
    buildings: [
      { name: 'HQ', rooms: withRoom.buildings[0]?.rooms ?? [] },
      { name: 'Warehouse', rooms: [] },
    ],
  });

  expect(renamed.buildings).toEqual([
    { name: 'HQ', rooms: ['Supply room'] },
    { name: 'Warehouse', rooms: [] },
  ]);
});

it('keeps drafts scoped to the authenticated user', async () => {
  const storage = memoryStorage();
  const store = createOnboardingDraftStore(storage);
  const ariDraft = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'SET_FACILITY_NAME',
    name: 'Maple Grove',
  });

  await store.save('user-alex', ariDraft);

  await expect(store.load('user-alex')).resolves.toEqual(ariDraft);
  await expect(store.load('user-jules')).resolves.toEqual(initialOnboardingDraft);
  expect(storage.setItem).toHaveBeenCalledWith(
    '@procuremate/onboarding-draft:v1:user-alex',
    JSON.stringify(ariDraft),
  );
});

it('discards invalid persisted versions instead of partially restoring them', async () => {
  const key = '@procuremate/onboarding-draft:v1:user-alex';
  const storage = memoryStorage({
    [key]: JSON.stringify({ ...initialOnboardingDraft, version: 1 }),
  });
  const store = createOnboardingDraftStore(storage);

  await expect(store.load('user-alex')).resolves.toEqual(initialOnboardingDraft);
  expect(storage.removeItem).toHaveBeenCalledWith(key);
});

it('serializes rapid draft writes and coalesces pending edits to the newest draft', async () => {
  let releaseFirst: (() => void) | undefined;
  const saved: string[] = [];
  const store = {
    clear: jest.fn(async () => undefined),
    load: jest.fn(async () => initialOnboardingDraft),
    save: jest.fn(async (_userId: string, draft: typeof initialOnboardingDraft) => {
      saved.push(draft.facilityName);
      if (saved.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    }),
  };
  const writer = createSerializedDraftWriter(store, 'user-alex');

  void writer.schedule({ ...initialOnboardingDraft, facilityName: 'M' });
  void writer.schedule({ ...initialOnboardingDraft, facilityName: 'Ma' });
  void writer.schedule({ ...initialOnboardingDraft, facilityName: 'Maple Grove' });
  await Promise.resolve();
  expect(saved).toEqual(['M']);

  releaseFirst?.();
  await writer.flush();

  expect(saved).toEqual(['M', 'Maple Grove']);
});

it('keeps facility completeness independent of buildings/rooms/volume', () => {
  expect(canContinueFacility(initialOnboardingDraft)).toBe(false);
  expect(
    canContinueFacility({
      ...initialOnboardingDraft,
      facilityTypeId: 'assisted_living',
      facilityName: 'Maple Grove',
    }),
  ).toBe(true);
});

it('keeps every ADD_ROOM/TOGGLE_ROOM reducer output within schema limits', () => {
  const tooLong = 'x'.repeat(121);
  const rejected = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'ADD_ROOM',
    building: 'Main building',
    name: tooLong,
  });
  expect(rejected).toEqual(initialOnboardingDraft);

  let draft = initialOnboardingDraft;
  for (let index = 0; index < 51; index += 1) {
    draft = reduceOnboardingDraft(draft, {
      type: 'ADD_ROOM',
      building: 'Main building',
      name: `Room ${index}`,
    });
    expect(onboardingDraftSchema.safeParse(draft).success).toBe(true);
  }
  expect(draft.buildings[0]?.rooms).toHaveLength(50);
});

it.each(['', '.', '.5', '1.', '1.5'])('keeps decimal volume input %s schema-valid', (value) => {
  const draft = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'SET_VOLUME',
    volume: { value },
  });

  expect(draft.volume.value).toBe(value);
  expect(onboardingDraftSchema.safeParse(draft).success).toBe(true);
});

it('merges partial SET_VOLUME updates without clobbering the other fields', () => {
  const withNoun = reduceOnboardingDraft(initialOnboardingDraft, {
    type: 'SET_VOLUME',
    volume: { noun: 'residents' },
  });
  const withValue = reduceOnboardingDraft(withNoun, {
    type: 'SET_VOLUME',
    volume: { value: '42' },
  });
  const withPeriod = reduceOnboardingDraft(withValue, {
    type: 'SET_VOLUME',
    volume: { period: 'month' },
  });

  expect(withPeriod.volume).toEqual({ value: '42', noun: 'residents', period: 'month' });
});
