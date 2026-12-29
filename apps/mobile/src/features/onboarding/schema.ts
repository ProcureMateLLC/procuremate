import { ALL_VERTICALS, type Vertical } from '@procuremate/shared-types';
import { z } from 'zod';

// Location Spec v1 §3 rebuild, mirrored onto the handheld. `confirm` still
// creates the org (buildings + rooms, and — carried along in the same POST —
// the volume answer, per `apps/web/app/api/onboarding/confirm/route.ts`'s
// optional `dailyVolume`), so it runs right after `rooms`/`volume`; `items`
// is the final step, walking the rooms the server just created. A v1 draft on
// disk is discarded rather than migrated (Task 16) — none of these names
// existed in v1, so an old draft simply fails this schema.
const onboardingStepSchema = z.enum([
  'facility',
  'buildings',
  'rooms',
  'volume',
  'confirm',
  'items',
]);

const locationNameSchema = z.string().trim().min(1).max(120);

const buildingSchema = z
  .object({
    // No `.min(1)`: the buildings screen adds a blank row for the operator
    // to name (mirrors web's `StepBuildings`), so the draft has to survive a
    // transient blank name. `buildingsProblem`/`canContinueBuildings` in
    // state.ts gate Continue on it instead of the schema rejecting it outright.
    name: z.string().max(120),
    rooms: z.array(locationNameSchema).max(50),
  })
  .strict();

const volumePeriodSchema = z.enum(['standing', 'day', 'week', 'month', 'year']);

const volumeSchema = z
  .object({
    value: z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d*)?$/),
    noun: z.string().max(40),
    period: volumePeriodSchema,
  })
  .strict();

export const onboardingDraftSchema = z
  .object({
    version: z.literal(2),
    step: onboardingStepSchema,
    facilityTypeId: z.string().min(1).nullable(),
    facilityName: z.string().max(120),
    buildings: z.array(buildingSchema).min(1).max(20),
    volume: volumeSchema,
  })
  .strict();

const verticalSchema = z.custom<Vertical>(
  (value) => typeof value === 'string' && ALL_VERTICALS.includes(value as Vertical),
  'Unknown vertical',
);

const facilityTypeOptionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    vertical: verticalSchema,
    locationSuggestions: z.array(locationNameSchema),
    activityPrompt: z.string().min(1).nullable(),
    activityUnit: z.string().min(1).nullable(),
  })
  .strict();

export const onboardingOptionsSchema = z
  .object({ facilityTypes: z.array(facilityTypeOptionSchema).min(1) })
  .strict();

export type OnboardingStep = z.infer<typeof onboardingStepSchema>;
export type OnboardingDraft = z.infer<typeof onboardingDraftSchema>;
export type OnboardingBuilding = z.infer<typeof buildingSchema>;
export type OnboardingVolume = z.infer<typeof volumeSchema>;
export type VolumePeriod = z.infer<typeof volumePeriodSchema>;
export type FacilityTypeOption = z.infer<typeof facilityTypeOptionSchema>;
export const VOLUME_PERIODS = volumePeriodSchema.options;
