/**
 * Per-type consumption coefficient library (Location System v2 §4.2 / Stage 9).
 *
 * Mate maintains these benchmarks; the operator never sees them. Each facility
 * type maps to an activity unit (residents, patients/day…), a default days-of-
 * supply + buffer, and a small library of common consumables with a
 * units-per-activity-unit-per-day rate. The par engine turns these + the
 * operator's daily volume into cold-start pars; self-tuning then converges each
 * toward observed burn. Numbers are deliberately conservative starting points —
 * they only need to be in the right ballpark before real usage corrects them.
 */
import type { ConsumptionCoefficient } from './par-engine';

export interface FacilityParConfig {
  /** Facility-type id (matches lib/onboarding/facility-types.ts). */
  facilityTypeId: string;
  /**
   * The activity unit the operator counts in, as a DISPLAY PHRASE that
   * `/api/par/volume` stores verbatim as `operation_unit` — for several
   * facility types this already carries its own period (e.g. "patients per
   * day"). Never feed this into a UI field that already has its own period
   * control; use `activityNoun` there instead.
   */
  activityUnit: string;
  /**
   * The bare plural noun for `activityUnit` (e.g. "patients" for "patients
   * per day"), with no period baked in. This is what a period-aware field —
   * the onboarding volume step's noun input — should default to; combining
   * `activityUnit` with a separate period control double-counts the period
   * ("patients per day" + "per day").
   */
  activityNoun: string;
  /** The onboarding question that elicits the daily activity volume. */
  activityPrompt: string;
  /** Default days of supply to hold between restocks. */
  daysOfSupply: number;
  /** Default safety buffer fraction. */
  buffer: number;
  coefficients: ConsumptionCoefficient[];
}

const c = (
  itemKey: string,
  itemName: string,
  unitsPerActivityPerDay: number,
  packSize: number,
): ConsumptionCoefficient => ({
  itemKey,
  itemName,
  unitsPerActivityPerDay,
  packSize,
  scalesWithActivity: true,
});

export const PAR_CONFIGS: Record<string, FacilityParConfig> = {
  nursing_home_ltc: {
    facilityTypeId: 'nursing_home_ltc',
    activityUnit: 'residents',
    activityNoun: 'residents',
    activityPrompt: 'How many residents do you care for?',
    daysOfSupply: 14,
    buffer: 0.1,
    coefficients: [
      c('gloves', 'Exam gloves', 6, 100),
      c('briefs', 'Incontinence briefs', 4, 96),
      c('wipes', 'Personal wipes', 8, 64),
      c('masks', 'Face masks', 2, 50),
      c('gowns', 'Isolation gowns', 0.5, 10),
      c('hand_sanitizer', 'Hand sanitizer', 0.05, 12),
      c('toilet_paper', 'Toilet paper', 0.4, 48),
      c('paper_towels', 'Paper towels', 0.3, 30),
    ],
  },
  assisted_living: {
    facilityTypeId: 'assisted_living',
    activityUnit: 'residents',
    activityNoun: 'residents',
    activityPrompt: 'How many residents do you care for?',
    daysOfSupply: 14,
    buffer: 0.1,
    coefficients: [
      c('gloves', 'Exam gloves', 3, 100),
      c('briefs', 'Incontinence briefs', 1.5, 96),
      c('wipes', 'Personal wipes', 4, 64),
      c('masks', 'Face masks', 1, 50),
      c('hand_sanitizer', 'Hand sanitizer', 0.04, 12),
      c('toilet_paper', 'Toilet paper', 0.4, 48),
      c('paper_towels', 'Paper towels', 0.25, 30),
    ],
  },
  dental_practice: {
    facilityTypeId: 'dental_practice',
    activityUnit: 'patients per day',
    activityNoun: 'patients',
    activityPrompt: 'How many patients do you see on a typical day?',
    daysOfSupply: 14,
    buffer: 0.15,
    coefficients: [
      c('gloves', 'Exam gloves', 4, 100),
      c('masks', 'Face masks', 2, 50),
      c('bibs', 'Patient bibs', 1, 500),
      c('sterilization_pouches', 'Sterilization pouches', 3, 200),
      c('saliva_ejectors', 'Saliva ejectors', 2, 100),
      c('gauze', 'Gauze', 4, 1000),
      c('floss', 'Dental floss', 1, 144),
    ],
  },
  medical_office: {
    facilityTypeId: 'medical_office',
    activityUnit: 'patients per day',
    activityNoun: 'patients',
    activityPrompt: 'How many patients do you see on a typical day?',
    daysOfSupply: 14,
    buffer: 0.15,
    coefficients: [
      c('gloves', 'Exam gloves', 4, 100),
      c('masks', 'Face masks', 1.5, 50),
      c('exam_table_paper', 'Exam table paper', 1, 12),
      c('gauze', 'Gauze', 3, 200),
      c('alcohol_pads', 'Alcohol prep pads', 3, 200),
      c('gowns', 'Exam gowns', 0.3, 50),
    ],
  },
  home_health_agency: {
    facilityTypeId: 'home_health_agency',
    activityUnit: 'visits per day',
    activityNoun: 'visits',
    activityPrompt: 'How many home visits do your staff make on a typical day?',
    daysOfSupply: 21,
    buffer: 0.2,
    coefficients: [
      c('gloves', 'Exam gloves', 4, 100),
      c('masks', 'Face masks', 1, 50),
      c('wipes', 'Personal wipes', 5, 64),
      c('gauze', 'Gauze', 3, 200),
      c('alcohol_pads', 'Alcohol prep pads', 3, 200),
    ],
  },
  other: {
    facilityTypeId: 'other',
    activityUnit: 'people served per day',
    activityNoun: 'people',
    activityPrompt: 'How many people do you serve on a typical day?',
    daysOfSupply: 14,
    buffer: 0.1,
    coefficients: [
      c('gloves', 'Gloves', 1, 100),
      c('paper_towels', 'Paper towels', 0.2, 30),
      c('hand_sanitizer', 'Hand sanitizer', 0.02, 12),
      c('trash_bags', 'Trash bags', 0.1, 100),
    ],
  },
  shelter: {
    facilityTypeId: 'shelter',
    activityUnit: 'residents',
    activityNoun: 'residents',
    activityPrompt: 'How many people do you shelter?',
    daysOfSupply: 14,
    buffer: 0.15,
    coefficients: [
      c('toilet_paper', 'Toilet paper', 0.5, 48),
      c('paper_towels', 'Paper towels', 0.3, 30),
      c('soap', 'Bar soap', 0.15, 72),
      c('shampoo', 'Shampoo', 0.1, 12),
      c('toothbrush', 'Toothbrushes', 0.05, 72),
      c('laundry_detergent', 'Laundry detergent', 0.05, 4),
      c('trash_bags', 'Trash bags', 0.4, 100),
      c('gloves', 'Disposable gloves', 1, 100),
    ],
  },
  food_bank: {
    facilityTypeId: 'food_bank',
    activityUnit: 'households per day',
    activityNoun: 'households',
    activityPrompt: 'How many households do you serve on a typical day?',
    daysOfSupply: 10,
    buffer: 0.2,
    coefficients: [
      c('grocery_bags', 'Grocery bags', 2, 500),
      c('boxes', 'Distribution boxes', 1, 25),
      c('gloves', 'Disposable gloves', 2, 100),
      c('hand_sanitizer', 'Hand sanitizer', 0.05, 12),
      c('trash_bags', 'Trash bags', 0.3, 100),
    ],
  },
  pharmacy: {
    facilityTypeId: 'pharmacy',
    activityUnit: 'prescriptions per day',
    activityNoun: 'prescriptions',
    activityPrompt: 'How many prescriptions do you fill on a typical day?',
    daysOfSupply: 14,
    buffer: 0.15,
    coefficients: [
      c('vials', 'Prescription vials', 1, 500),
      c('labels', 'Prescription labels', 1.2, 1000),
      c('bags', 'Prescription bags', 1, 1000),
      c('gloves', 'Exam gloves', 0.5, 100),
      c('counting_trays', 'Counting tray liners', 0.1, 100),
    ],
  },
  grocery_store: {
    facilityTypeId: 'grocery_store',
    activityUnit: 'customers per day',
    activityNoun: 'customers',
    activityPrompt: 'How many customers do you serve on a typical day?',
    daysOfSupply: 7,
    buffer: 0.2,
    coefficients: [
      c('bags', 'Shopping bags', 1.5, 500),
      c('receipt_rolls', 'Receipt paper rolls', 0.01, 50),
      c('produce_bags', 'Produce bags', 0.8, 1000),
      c('cleaning_spray', 'Cleaning spray', 0.01, 12),
      c('trash_bags', 'Trash bags', 0.05, 100),
    ],
  },
  restaurant: {
    facilityTypeId: 'restaurant',
    activityUnit: 'covers per day',
    activityNoun: 'covers',
    activityPrompt: 'How many covers do you serve on a typical day?',
    daysOfSupply: 7,
    buffer: 0.2,
    coefficients: [
      c('napkins', 'Napkins', 2, 500),
      c('takeout_containers', 'Takeout containers', 0.6, 250),
      c('gloves', 'Food service gloves', 1.5, 100),
      c('dish_soap', 'Dish soap', 0.02, 6),
      c('foil_wrap', 'Foil / wrap', 0.05, 12),
      c('trash_bags', 'Trash bags', 0.15, 100),
    ],
  },
  hardware: {
    facilityTypeId: 'hardware',
    activityUnit: 'customers per day',
    activityNoun: 'customers',
    activityPrompt: 'How many customers do you serve on a typical day?',
    daysOfSupply: 21,
    buffer: 0.2,
    coefficients: [
      c('bags', 'Shopping bags', 0.8, 500),
      c('receipt_rolls', 'Receipt paper rolls', 0.01, 50),
      c('shop_towels', 'Shop towels', 0.05, 12),
    ],
  },
  nonprofit: {
    facilityTypeId: 'nonprofit',
    activityUnit: 'people served per day',
    activityNoun: 'people',
    activityPrompt: 'How many people do you serve on a typical day?',
    daysOfSupply: 14,
    buffer: 0.15,
    coefficients: [
      c('paper_towels', 'Paper towels', 0.2, 30),
      c('trash_bags', 'Trash bags', 0.2, 100),
      c('gloves', 'Disposable gloves', 0.5, 100),
      c('hand_sanitizer', 'Hand sanitizer', 0.03, 12),
    ],
  },
  it: {
    facilityTypeId: 'it',
    activityUnit: 'staff',
    activityNoun: 'staff',
    activityPrompt: 'How many staff work out of this office?',
    daysOfSupply: 30,
    buffer: 0.15,
    coefficients: [
      c('paper', 'Printer paper', 0.5, 5000),
      c('toner', 'Toner cartridges', 0.002, 1),
      c('coffee', 'Coffee', 0.05, 40),
      c('paper_towels', 'Paper towels', 0.05, 30),
      c('cleaning_wipes', 'Cleaning wipes', 0.05, 75),
    ],
  },
};

export function parConfigFor(facilityTypeId: string): FacilityParConfig | undefined {
  return PAR_CONFIGS[facilityTypeId];
}
