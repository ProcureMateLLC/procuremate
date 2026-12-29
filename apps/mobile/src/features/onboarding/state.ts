import type {
  OnboardingBuilding,
  OnboardingDraft,
  OnboardingStep,
  OnboardingVolume,
} from './schema';
import { onboardingDraftSchema } from './schema';

const DRAFT_STORAGE_PREFIX = '@procuremate/onboarding-draft:v1:';

export const initialOnboardingDraft: OnboardingDraft = {
  version: 2,
  step: 'facility',
  facilityTypeId: null,
  facilityName: '',
  buildings: [{ name: 'Main building', rooms: [] }],
  volume: { value: '', noun: '', period: 'day' },
};

export type OnboardingDraftAction =
  | Readonly<{ type: 'REPLACE'; draft: OnboardingDraft }>
  | Readonly<{ type: 'SET_STEP'; step: OnboardingStep }>
  | Readonly<{ type: 'SET_FACILITY_TYPE'; facilityTypeId: string }>
  | Readonly<{ type: 'SET_FACILITY_NAME'; name: string }>
  | Readonly<{ type: 'SET_BUILDINGS'; buildings: readonly OnboardingBuilding[] }>
  | Readonly<{ type: 'TOGGLE_ROOM'; building: string; name: string }>
  | Readonly<{ type: 'ADD_ROOM'; building: string; name: string }>
  | Readonly<{ type: 'SET_VOLUME'; volume: Partial<OnboardingVolume> }>
  | Readonly<{ type: 'RESET' }>;

export interface DraftStorage {
  getItem(key: string): Promise<string | null>;
  removeItem(key: string): Promise<void>;
  setItem(key: string, value: string): Promise<void>;
}

export type OnboardingDraftStore = Readonly<{
  clear(userId: string): Promise<void>;
  load(userId: string): Promise<OnboardingDraft>;
  save(userId: string, draft: OnboardingDraft): Promise<void>;
}>;

export type SerializedDraftWriter = Readonly<{
  flush(): Promise<void>;
  schedule(draft: OnboardingDraft): Promise<void>;
}>;

export function reduceOnboardingDraft(
  draft: OnboardingDraft,
  action: OnboardingDraftAction,
): OnboardingDraft {
  return onboardingDraftSchema.parse(reduceValidatedDraft(draft, action));
}

function reduceValidatedDraft(
  draft: OnboardingDraft,
  action: OnboardingDraftAction,
): OnboardingDraft {
  switch (action.type) {
    case 'REPLACE':
      return action.draft;
    case 'SET_STEP':
      return { ...draft, step: action.step };
    case 'SET_FACILITY_TYPE':
      if (action.facilityTypeId.trim() === '') return draft;
      return { ...draft, facilityTypeId: action.facilityTypeId };
    case 'SET_FACILITY_NAME':
      return { ...draft, facilityName: action.name.slice(0, 120) };
    case 'SET_BUILDINGS':
      if (action.buildings.length === 0 || action.buildings.length > 20) return draft;
      return { ...draft, buildings: action.buildings.map((building) => ({ ...building })) };
    case 'TOGGLE_ROOM': {
      const name = normalizeLocationName(action.name);
      if (name === '' || name.length > 120) return draft;
      return {
        ...draft,
        buildings: draft.buildings.map((building) => {
          if (!sameName(building.name, action.building)) return building;
          const key = locationKey(name);
          const isSelected = building.rooms.some((room) => locationKey(room) === key);
          if (!isSelected && building.rooms.length >= 50) return building;
          return {
            ...building,
            rooms: isSelected
              ? building.rooms.filter((room) => locationKey(room) !== key)
              : [...building.rooms, name],
          };
        }),
      };
    }
    case 'ADD_ROOM': {
      const name = normalizeLocationName(action.name);
      if (name === '' || name.length > 120) return draft;
      return {
        ...draft,
        buildings: draft.buildings.map((building) => {
          if (!sameName(building.name, action.building)) return building;
          if (building.rooms.length >= 50) return building;
          return { ...building, rooms: appendUnique(building.rooms, name) };
        }),
      };
    }
    case 'SET_VOLUME': {
      const patch = action.volume;
      if (patch.value !== undefined && !/^(?:\d+(?:\.\d*)?|\.\d*)?$/.test(patch.value)) {
        return draft;
      }
      return { ...draft, volume: { ...draft.volume, ...patch } };
    }
    case 'RESET':
      return initialOnboardingDraft;
  }
}

export function normalizeLocationName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

export function createOnboardingDraftStore(storage: DraftStorage): OnboardingDraftStore {
  return {
    clear: (userId) => storage.removeItem(draftKey(userId)),
    load: async (userId) => {
      const key = draftKey(userId);
      const persisted = await storage.getItem(key);
      if (persisted === null) return initialOnboardingDraft;

      try {
        const parsed = onboardingDraftSchema.safeParse(JSON.parse(persisted) as unknown);
        if (parsed.success) return parsed.data;
      } catch {
        // Invalid local JSON is discarded below and never reaches the form.
      }

      // A v1 (or any other stale) draft fails the v2 schema above and is
      // discarded here rather than migrated — an in-flight onboarding draft
      // is not worth a migration path (Task 16).
      await storage.removeItem(key);
      return initialOnboardingDraft;
    },
    save: async (userId, draft) => {
      const parsed = onboardingDraftSchema.parse(draft);
      await storage.setItem(draftKey(userId), JSON.stringify(parsed));
    },
  };
}

export function createSerializedDraftWriter(
  store: OnboardingDraftStore,
  userId: string,
): SerializedDraftWriter {
  let pending: OnboardingDraft | null = null;
  let active: Promise<void> | null = null;

  const start = (): Promise<void> => {
    const operation = (async () => {
      while (pending !== null) {
        const next = pending;
        pending = null;
        await store.save(userId, next);
      }
    })();
    active = operation;

    const settle = () => {
      if (active === operation) active = null;
      if (pending !== null && active === null) void start();
    };
    void operation.then(settle, settle);
    return operation;
  };

  return {
    flush: async () => {
      while (active !== null || pending !== null) {
        await (active ?? start());
      }
    },
    schedule: (draft) => {
      pending = draft;
      return active ?? start();
    },
  };
}

export function canContinueFacility(draft: OnboardingDraft): boolean {
  return draft.facilityTypeId !== null && draft.facilityName.trim().length > 0;
}

/** Blank names and case-insensitive duplicates both block Continue on the buildings step. */
export function buildingsProblem(
  buildings: readonly OnboardingBuilding[],
): 'blank' | 'duplicate' | null {
  const trimmed = buildings.map((building) => building.name.trim());
  if (trimmed.some((name) => name.length === 0)) return 'blank';
  const lowered = trimmed.map((name) => name.toLocaleLowerCase());
  if (new Set(lowered).size !== lowered.length) return 'duplicate';
  return null;
}

export function canContinueBuildings(buildings: readonly OnboardingBuilding[]): boolean {
  return buildings.length > 0 && buildingsProblem(buildings) === null;
}

/** Every building needs at least one room before the org can be created. */
export function buildingsMissingRooms(
  buildings: readonly OnboardingBuilding[],
): readonly OnboardingBuilding[] {
  return buildings.filter((building) => building.rooms.length === 0);
}

export function canContinueRooms(buildings: readonly OnboardingBuilding[]): boolean {
  return buildingsMissingRooms(buildings).length === 0;
}

export function getDailyVolumeError(value: string): string | null {
  if (value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return 'Enter a number greater than 0.';
  if (amount > 1_000_000) return 'Enter 1,000,000 or less.';
  return null;
}

/** The volume step is always skippable — this only guards the Finish action. */
export function canFinishVolume(volume: OnboardingVolume): boolean {
  if (volume.value.trim() === '') return false;
  return getDailyVolumeError(volume.value) === null && volume.noun.trim().length > 0;
}

/** Days each period spans; a standing count is already a daily level. Mirrors
 *  `apps/web/lib/onboarding/volume.ts`'s DIVISOR — mobile can't import from
 *  apps/web, so this small pure conversion is kept in step with it here. */
const VOLUME_PERIOD_DIVISOR: Readonly<Record<OnboardingVolume['period'], number>> = {
  standing: 1,
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

/**
 * Reduces the operator's volume answer to a daily activity rate, the shape
 * `/api/onboarding/confirm`'s optional `dailyVolume` expects. Returns null
 * when the answer is incomplete or invalid — the confirm POST simply omits
 * the field then, exactly like skipping this step.
 */
export function dailyVolumeFromAnswer(volume: OnboardingVolume): number | null {
  if (!canFinishVolume(volume)) return null;
  const amount = Number(volume.value);
  return amount / VOLUME_PERIOD_DIVISOR[volume.period];
}

export function canConfirmOnboarding(draft: OnboardingDraft): boolean {
  return (
    canContinueFacility(draft) &&
    canContinueBuildings(draft.buildings) &&
    canContinueRooms(draft.buildings)
  );
}

function draftKey(userId: string): string {
  if (userId.trim() === '') throw new Error('An authenticated user is required');
  return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(userId)}`;
}

function appendUnique(names: readonly string[], name: string): string[] {
  const key = locationKey(name);
  return names.some((candidate) => locationKey(candidate) === key) ? [...names] : [...names, name];
}

function locationKey(name: string): string {
  return normalizeLocationName(name).toLocaleLowerCase();
}

function sameName(a: string, b: string): boolean {
  return locationKey(a) === locationKey(b);
}
