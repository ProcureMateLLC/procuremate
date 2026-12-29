import { roomProductCatalogSchema } from '../room-product-catalog';

/**
 * Near-twin room rows and readings of them, shared by the unit test and the
 * generated parity fixture (room-product-recognition-contract.json `grounding`),
 * so the Python replica is held to the same answers. The Listerine readings are
 * the label words Gemini returned on the C1-dev clips (R1/R2/V1-V3, 2026-10-10).
 */
const ID = {
  totalCare: '6a000000-0000-4000-8000-000000000001',
  alcoholFreeSmall: '6a000000-0000-4000-8000-000000000002',
  alcoholFreeLarge: '6a000000-0000-4000-8000-000000000003',
  coolMint: '6a000000-0000-4000-8000-000000000004',
  leader91: '6a000000-0000-4000-8000-000000000005',
  leader70: '6a000000-0000-4000-8000-000000000006',
  equate70: '6a000000-0000-4000-8000-000000000007',
  syrup250: '6a000000-0000-4000-8000-000000000008',
  syrup500: '6a000000-0000-4000-8000-000000000009',
} as const;

const row = (id: string, display_name: string, brand: string) => ({
  inventory_item_id: id,
  canonical_item_id: null,
  display_name,
  canonical_name: display_name,
  brand,
  unit_name: 'bottle',
});

export const GROUNDING_CATALOG = roomProductCatalogSchema.parse({
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'d'.repeat(64)}`,
  room_id: '6b000000-0000-4000-8000-000000000001',
  truncated: false,
  items: [
    row(ID.totalCare, 'Listerine Total Care Mouthwash', 'Listerine'),
    row(ID.alcoholFreeSmall, 'Listerine Total Care Alcohol Free Mouthwash (small)', 'Listerine'),
    row(ID.alcoholFreeLarge, 'Listerine Total Care Alcohol Free Mouthwash (large)', 'Listerine'),
    row(ID.coolMint, 'Listerine Cool Mint Antiseptic Mouthwash', 'Listerine'),
    row(ID.leader91, 'Leader Rubbing Alcohol 91% 16 fl oz', 'Leader'),
    row(ID.leader70, 'Leader Rubbing Alcohol 70% 16 fl oz', 'Leader'),
    row(ID.equate70, 'Equate Isopropyl Alcohol 70% 16 fl oz', 'Equate'),
    row(ID.syrup250, 'Cough Syrup 250mL', 'A & B'),
    row(ID.syrup500, 'Cough Syrup 500 mL', 'A&B'),
  ],
});

interface Label {
  name: string;
  brand: string;
  variant: string;
  size: string;
  visible_text: string;
}

const TOTAL_CARE: Label = {
  name: 'TOTAL CARE',
  brand: 'LISTERINE',
  variant: '',
  size: '',
  visible_text: 'LISTERINE TOTAL CARE',
};
const ALCOHOL_FREE: Label = {
  name: 'TOTAL CARE',
  brand: 'LISTERINE',
  variant: 'ALCOHOL FREE',
  size: '',
  visible_text: 'LISTERINE TOTAL CARE ALCOHOL FREE',
};

export const GROUNDING_CASES: readonly {
  name: string;
  label: Label;
  chosen: string;
  kept: boolean;
}[] = [
  {
    name: 'an Alcohol Free choice for a label read only as Total Care',
    label: TOTAL_CARE,
    chosen: ID.alcoholFreeSmall,
    kept: false,
  },
  {
    name: 'the same choice when Total Care was read as the variant',
    label: {
      ...TOTAL_CARE,
      name: 'LISTERINE TOTAL CARE',
      variant: 'TOTAL CARE',
    },
    chosen: ID.alcoholFreeSmall,
    kept: false,
  },
  {
    name: 'an Alcohol Free choice for a label that says Alcohol Free',
    label: ALCOHOL_FREE,
    chosen: ID.alcoholFreeSmall,
    kept: true,
  },
  {
    name: 'a Total Care choice for a label read as Total Care',
    label: TOTAL_CARE,
    chosen: ID.totalCare,
    kept: true,
  },
  {
    name: 'a Total Care choice for a label that says Alcohol Free',
    label: ALCOHOL_FREE,
    chosen: ID.totalCare,
    kept: false,
  },
  {
    name: 'a size twin, which only size words tell apart',
    label: ALCOHOL_FREE,
    chosen: ID.alcoholFreeLarge,
    kept: true,
  },
  {
    name: 'a brand-only label among several of that brand',
    label: { name: 'LISTERINE', brand: '', variant: '', size: '', visible_text: 'LISTERINE' },
    chosen: ID.totalCare,
    kept: false,
  },
  {
    name: 'a different product of the brand, read by its own words',
    label: {
      name: 'COOL MINT',
      brand: 'LISTERINE',
      variant: '',
      size: '',
      visible_text: 'LISTERINE COOL MINT',
    },
    chosen: ID.coolMint,
    kept: true,
  },
  {
    name: 'a 91% choice for a label that says 70%',
    label: {
      name: 'RUBBING ALCOHOL',
      brand: 'LEADER',
      variant: '70%',
      size: '',
      visible_text: 'LEADER RUBBING ALCOHOL 70%',
    },
    chosen: ID.leader91,
    kept: false,
  },
  {
    name: 'a 91% choice for a label that says 91 %',
    label: {
      name: 'RUBBING ALCOHOL',
      brand: 'LEADER',
      variant: '',
      size: '',
      visible_text: 'LEADER RUBBING ALCOHOL 91 %',
    },
    chosen: ID.leader91,
    kept: true,
  },
  {
    name: 'a row of another brand, never compared with these',
    label: {
      name: 'ISOPROPYL ALCOHOL',
      brand: 'EQUATE',
      variant: '70%',
      size: '',
      visible_text: 'EQUATE ISOPROPYL ALCOHOL 70%',
    },
    chosen: ID.equate70,
    kept: true,
  },
  {
    name: 'a size-only pair, whichever way its unit is written',
    label: {
      name: 'Cough Syrup',
      brand: 'A & B',
      variant: '',
      size: '',
      visible_text: 'A & B Cough Syrup',
    },
    chosen: ID.syrup250,
    kept: true,
  },
];

/** The reply Gemini would send for one case: one bottle taken, matched to `chosen`. */
export function groundingReply(label: Label, chosen: string) {
  return JSON.stringify({
    movements: [
      {
        seconds: 1,
        direction: 'removed',
        product: { ...label, package_type: 'bottle', identity_readable: true, quantity: 1 },
        selection: { status: 'matched', inventory_item_id: chosen },
      },
    ],
  });
}
