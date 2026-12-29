import { CAMERA_CLIP_NOTICE_SENTENCE } from './camera-privacy';

/**
 * Vertical configuration. The brief calls for one prompt template, one data model,
 * one product — with vertical-specific configuration injected at runtime. Adding
 * a new vertical = adding one entry here.
 *
 * Foundation Spec v2 §5.3 — this is the code-level vertical_config the spec mandates
 * (config lives in code, not the DB, because it is product config not customer data).
 * Each entry carries what the product actually reads: the vision prompt's room words
 * (promptDescription, roomType), the posted camera notice (signageTemplate), the
 * inventory categories, and the default optimization mode written at org creation.
 */

export type Vertical =
  | 'homeless_shelter'
  | 'grocery_store'
  | 'pharmacy'
  | 'food_bank'
  | 'medical_clinic'
  | 'restaurant'
  // Foundation Spec v2 §5.2 — merged-in spec verticals.
  | 'nursing_home'
  | 'hardware'
  | 'nonprofit'
  | 'it'
  | 'other';

/** Foundation Spec v2 §4.2 (Build Spec) — org-level optimization mode. */
export type OptimizationMode = 'smart' | 'cheapest' | 'consolidated';

export interface VerticalConfig {
  id: Vertical;
  displayName: string;
  /** Used inside the prompt: "...inventory tracking system for a [VERTICAL_DESCRIPTION] [ROOM_TYPE]." */
  promptDescription: string;
  /** Used inside the prompt as the room noun. */
  roomType: string;
  /** Signage template to print and post in the monitored area. */
  signageTemplate: string;
  // ---- Foundation Spec v2 §5.3.1 personalization ----
  /** Pre-seeded inventory categories for this vertical (dashboard + add-item). */
  inventoryCategories: string[];
  /** Default optimization mode written to org_settings at org creation. */
  defaultOptimizationMode: OptimizationMode;
}

export const VERTICAL_CONFIGS: Record<Vertical, VerticalConfig> = {
  homeless_shelter: {
    id: 'homeless_shelter',
    displayName: 'Homeless Shelter',
    promptDescription: 'homeless shelter',
    roomType: 'supply room',
    signageTemplate: `This area is monitored for inventory tracking only. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Hygiene', 'Clothing', 'Food', 'Cleaning', 'Medical'],
    defaultOptimizationMode: 'cheapest',
  },
  grocery_store: {
    id: 'grocery_store',
    displayName: 'Grocery Store',
    promptDescription: 'grocery store',
    roomType: 'stockroom',
    signageTemplate: `Stockroom under inventory monitoring. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Produce', 'Dairy', 'Dry Goods', 'Beverages', 'Cleaning'],
    defaultOptimizationMode: 'smart',
  },
  pharmacy: {
    id: 'pharmacy',
    displayName: 'Pharmacy',
    promptDescription: 'independent pharmacy',
    roomType: 'supply and OTC storage area',
    signageTemplate: `Inventory tracking system in operation. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Rx', 'OTC', 'Supplies', 'Packaging'],
    defaultOptimizationMode: 'smart',
  },
  food_bank: {
    id: 'food_bank',
    displayName: 'Food Bank',
    promptDescription: 'food bank',
    roomType: 'warehouse and distribution area',
    signageTemplate: `This area is monitored for inventory tracking only. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Dry Goods', 'Refrigerated', 'Frozen', 'Hygiene', 'Baby Supplies'],
    defaultOptimizationMode: 'cheapest',
  },
  medical_clinic: {
    id: 'medical_clinic',
    displayName: 'Medical Clinic / Dental Office',
    promptDescription: 'medical clinic or dental office',
    roomType: 'supply closet',
    signageTemplate: `Supply closet monitoring active. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Exam Supplies', 'PPE', 'Pharmaceuticals', 'Office', 'Cleaning'],
    defaultOptimizationMode: 'smart',
  },
  restaurant: {
    id: 'restaurant',
    displayName: 'Restaurant / Food Service',
    promptDescription: 'restaurant',
    roomType: 'walk-in storage and dry storage',
    signageTemplate: `Storage area under inventory monitoring. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Produce', 'Proteins', 'Dry Goods', 'Beverages', 'Cleaning'],
    defaultOptimizationMode: 'cheapest',
  },
  // ---- Foundation Spec v2 §5.2 merged-in verticals ----
  nursing_home: {
    id: 'nursing_home',
    displayName: 'Nursing Home / LTC',
    promptDescription: 'nursing home or long-term care facility',
    roomType: 'supply and medication storage area',
    signageTemplate: `Supply storage under inventory monitoring. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: [
      'Medical',
      'Pharmaceuticals',
      'Food Service',
      'Janitorial',
      'Resident Care',
    ],
    defaultOptimizationMode: 'consolidated',
  },
  hardware: {
    id: 'hardware',
    displayName: 'Hardware Store',
    promptDescription: 'hardware store',
    roomType: 'stockroom',
    signageTemplate: `Stockroom under inventory monitoring. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Fasteners', 'Tools', 'Electrical', 'Plumbing', 'Safety'],
    defaultOptimizationMode: 'cheapest',
  },
  nonprofit: {
    id: 'nonprofit',
    displayName: 'Nonprofit',
    promptDescription: 'nonprofit organization',
    roomType: 'supply room',
    signageTemplate: `This area is monitored for inventory tracking only. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Program Supplies', 'Office', 'Donations', 'Food', 'Cleaning'],
    defaultOptimizationMode: 'cheapest',
  },
  it: {
    id: 'it',
    displayName: 'IT / Help Desk',
    promptDescription: 'IT department or help desk',
    roomType: 'equipment storage room',
    signageTemplate: `Equipment storage under inventory monitoring. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['Hardware', 'Software', 'Accessories', 'Consumables'],
    defaultOptimizationMode: 'smart',
  },
  other: {
    id: 'other',
    displayName: 'Other',
    promptDescription: 'business',
    roomType: 'storage area',
    signageTemplate: `This area is monitored for inventory tracking only. ${CAMERA_CLIP_NOTICE_SENTENCE}`,
    inventoryCategories: ['General', 'Supplies', 'Equipment', 'Cleaning'],
    defaultOptimizationMode: 'smart',
  },
};

export function getVerticalConfig(vertical: Vertical): VerticalConfig {
  return VERTICAL_CONFIGS[vertical];
}

export const ALL_VERTICALS: Vertical[] = Object.keys(VERTICAL_CONFIGS) as Vertical[];
