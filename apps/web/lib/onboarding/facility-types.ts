import type { Vertical } from '@procuremate/shared-types';

/**
 * Location Spec v1 §3.2 / §3.3 — the facility types the redesigned onboarding
 * offers as tap-to-select chips, each with the location suggestions pre-populated
 * in step 2.
 *
 * `vertical` maps each spec facility type onto the platform's existing `vertical_t`
 * enum (used for prompt/config personalization), while the user-facing `label` is
 * preserved verbatim in `organizations.vertical_subtype` so the specific facility
 * type ("Assisted living", "Dental practice", …) is never lost.
 */
export interface FacilityTypeOption {
  /** Stable identifier sent from the client and validated server-side. */
  id: string;
  /** User-facing chip label (also stored as vertical_subtype). */
  label: string;
  /** Mapped platform vertical for organizations.vertical. */
  vertical: Vertical;
  /** Pre-populated location suggestions for step 2 (§3.3). */
  locationSuggestions: string[];
  /**
   * What one stock area is called in this kind of business, used in the rooms
   * step's wording. Care and pharmacy settings say 'supply area'; everyone else
   * gets `DEFAULT_AREA_NOUN`. Web-only: the phone's onboarding payload lists its
   * fields explicitly and never carries this.
   */
  areaNoun?: string;
  /**
   * The neutral room created for a building the person left without one, so
   * every building still has a room to hold stock. Never a specific room the
   * business might not have (no 'Freezer'); defaults to `DEFAULT_AREA_NAME`.
   */
  defaultArea?: string;
}

export const DEFAULT_AREA_NOUN = 'stock area';
export const DEFAULT_AREA_NAME = 'Main area';

/** Care and pharmacy settings call a stock area a supply area. */
const CARE_AREA = { areaNoun: 'supply area', defaultArea: 'Main supply area' } as const;

export const FACILITY_TYPES: readonly FacilityTypeOption[] = [
  {
    id: 'nursing_home_ltc',
    label: 'Nursing home / LTC',
    vertical: 'nursing_home',
    ...CARE_AREA,
    locationSuggestions: [
      'Central supply',
      'Linen closet',
      'Floor supply closet',
      'Laundry room',
      'Kitchen',
      'Housekeeping closet',
      'Floor 2 storage',
      'Floor 3 storage',
      'Basement storage',
    ],
  },
  {
    id: 'assisted_living',
    label: 'Assisted living',
    vertical: 'nursing_home',
    ...CARE_AREA,
    locationSuggestions: [
      'Main supply room',
      'Kitchen',
      'Housekeeping closet',
      'Common area storage',
    ],
  },
  {
    id: 'dental_practice',
    label: 'Dental practice',
    vertical: 'medical_clinic',
    ...CARE_AREA,
    locationSuggestions: ['Supply closet', 'Sterilization room', 'Reception storage'],
  },
  {
    id: 'medical_office',
    label: 'Medical office',
    vertical: 'medical_clinic',
    ...CARE_AREA,
    locationSuggestions: ['Supply closet', 'Exam room storage', 'Break room'],
  },
  {
    id: 'home_health_agency',
    label: 'Home health agency',
    vertical: 'medical_clinic',
    ...CARE_AREA,
    locationSuggestions: ['Main storage', 'Vehicle supplies', 'Office storage'],
  },
  {
    id: 'shelter',
    label: 'Shelter / transitional housing',
    vertical: 'homeless_shelter',
    locationSuggestions: [
      'Main supply room',
      'Donation intake',
      'Kitchen',
      'Housekeeping closet',
      'Linen storage',
      'Client supply closet',
    ],
  },
  {
    id: 'food_bank',
    label: 'Food bank',
    vertical: 'food_bank',
    locationSuggestions: [
      'Dry goods storage',
      'Cold storage',
      'Freezer',
      'Intake / sorting',
      'Distribution floor',
    ],
  },
  {
    id: 'pharmacy',
    label: 'Pharmacy',
    vertical: 'pharmacy',
    ...CARE_AREA,
    locationSuggestions: ['Dispensing area', 'Back stock', 'Cold storage', 'Front retail'],
  },
  {
    id: 'grocery_store',
    label: 'Grocery store',
    vertical: 'grocery_store',
    locationSuggestions: ['Back stock', 'Cold storage', 'Freezer', 'Sales floor'],
  },
  {
    id: 'restaurant',
    label: 'Restaurant',
    vertical: 'restaurant',
    locationSuggestions: [
      'Dry storage',
      'Walk-in cooler',
      'Freezer',
      'Bar storage',
      'Cleaning supplies',
    ],
  },
  {
    id: 'hardware',
    label: 'Hardware / trade supply',
    vertical: 'hardware',
    locationSuggestions: ['Back stock', 'Sales floor', 'Yard storage'],
  },
  {
    id: 'nonprofit',
    label: 'Nonprofit / community org',
    vertical: 'nonprofit',
    locationSuggestions: ['Main storage', 'Program supplies', 'Office storage'],
  },
  {
    id: 'it',
    label: 'IT / office',
    vertical: 'it',
    locationSuggestions: ['Supply closet', 'IT storage', 'Break room'],
  },
  {
    id: 'other',
    label: 'Other',
    vertical: 'other',
    locationSuggestions: ['Main storage', 'Secondary storage'],
  },
] as const;

const FACILITY_TYPE_BY_ID: Record<string, FacilityTypeOption> = Object.fromEntries(
  FACILITY_TYPES.map((t) => [t.id, t]),
);

export function getFacilityType(id: string): FacilityTypeOption | undefined {
  return FACILITY_TYPE_BY_ID[id];
}

/** The word for one stock area in this business ('supply area', 'stock area'). */
export function areaNounFor(type: FacilityTypeOption | undefined): string {
  return type?.areaNoun ?? DEFAULT_AREA_NOUN;
}

/** The neutral room given to a building that was left without one. */
export function defaultAreaFor(type: FacilityTypeOption | undefined): string {
  return type?.defaultArea ?? DEFAULT_AREA_NAME;
}

/** Tuple of valid ids for Zod enum validation on the confirm endpoint. */
export const FACILITY_TYPE_IDS = FACILITY_TYPES.map((t) => t.id) as [string, ...string[]];
