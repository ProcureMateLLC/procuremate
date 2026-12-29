import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getEnv, resetEnvCache } from '@/lib/env';
import { completeStructured } from '@/lib/gemini/client';
import { ClipReadingMalformedError, clipModelId } from '../clip-recognition';
import {
  QUANTITY_PROMPT,
  STOCK_QUANTITY_CONTRACT,
  STOCK_QUANTITY_RULE,
  printedPackCount,
} from '../clip-quantity';
import { ROOM_CATALOG_CONTRACT, roomProductCatalogSchema } from '../room-product-catalog';
import {
  COUNTED_CATALOG_PROMPT,
  COUNTED_CATALOG_SELECTION_RULE,
  catalogClipPolicyId,
  catalogClipReadingRequest,
  parseCatalogClipReading,
} from '../room-product-recognition';
import { GROUNDING_CASES, GROUNDING_CATALOG } from './catalog-grounding-cases';

/**
 * The counted reader (room-catalog-v2, Helpers 0.3.16+) as the offline evaluator
 * replays it: the exact request, its policy id, and how the route reads each reply
 * (quantity evidence, drink packs, before/after, the counted grounding rule and the
 * exact-repeat filter). The Python replica, `CountedCatalogClipContract` in
 * agent/scripts/clip_contract.py, must give these answers. The v1 fixture beside it
 * stays as it is: installed 0.3.15 Helpers still read that contract.
 */
const CONTRACT = '../../../../../fixtures/camera/room-product-counted-contract.json';
const REGENERATE =
  'npm --workspace @procuremate/web run test -- --run lib/vision/__tests__/room-product-counted-contract.test.ts --update';
const OPTIONS = { quantityEvidence: true } as const;
const FRAMES = [
  { t: 0.25, jpeg_b64: 'AAAA' },
  { t: 0.35, jpeg_b64: 'BBBB' },
];
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const ID = {
  gatorade: '11111111-1111-4111-a111-111111111111',
  listerine: '22222222-2222-4222-a222-222222222222',
  water: '33333333-3333-4333-a333-333333333333',
  missing: '55555555-5555-4555-8555-555555555555',
} as const;
const CATALOG = roomProductCatalogSchema.parse({
  contract: ROOM_CATALOG_CONTRACT,
  snapshot_id: `sha256:${'e'.repeat(64)}`,
  room_id: '44444444-4444-4444-a444-444444444444',
  truncated: false,
  items: [
    {
      inventory_item_id: ID.gatorade,
      canonical_item_id: ID.gatorade,
      display_name: 'Gatorade Lemon Lime 20 fl oz',
      canonical_name: 'Gatorade Lemon Lime',
      brand: 'Gatorade',
      unit_name: 'bottle',
    },
    {
      inventory_item_id: ID.listerine,
      canonical_item_id: null,
      display_name: 'Listerine Total Care Mouthwash',
      canonical_name: 'Total Care Anticavity Mouthwash',
      brand: 'Listerine',
      unit_name: 'bottle',
    },
    {
      inventory_item_id: ID.water,
      canonical_item_id: ID.water,
      display_name: 'Acme Water',
      canonical_name: 'Water',
      brand: 'Acme',
      unit_name: 'bottle',
    },
  ],
});
const LISTERINE = {
  name: 'Total Care',
  brand: 'Listerine',
  variant: '',
  size: '',
  package_type: 'bottle',
  visible_text: 'LISTERINE TOTAL CARE',
  identity_readable: true,
  quantity: 1,
};
const GATORADE = {
  name: 'Gatorade',
  brand: 'Gatorade',
  variant: 'Lemon Lime',
  size: '20 FL OZ',
  package_type: 'bottle',
  visible_text: 'GATORADE LEMON LIME 6 PACK 20 FL OZ',
  identity_readable: true,
  quantity: 1,
};
const ONE = {
  kind: 'individual',
  packages_moved: 1,
  units_per_package: 1,
  label_text: '',
  before: 4,
  after: 3,
};
const PACK = {
  kind: 'beverage_pack',
  packages_moved: 1,
  units_per_package: 6,
  label_text: '6 PACK',
  before: 0,
  after: 6,
};
const take = (overrides: Record<string, unknown> = {}) => ({
  seconds: 2,
  direction: 'removed',
  product: LISTERINE,
  selection: { status: 'matched', inventory_item_id: ID.listerine },
  quantity_evidence: ONE,
  ...overrides,
});
const pack = (overrides: Record<string, unknown> = {}) => ({
  seconds: 3,
  direction: 'added',
  product: GATORADE,
  selection: { status: 'matched', inventory_item_id: ID.gatorade },
  quantity_evidence: PACK,
  ...overrides,
});
const reply = (...movements: unknown[]) => JSON.stringify({ movements });
/** A character by its code point: full-width digits and Unicode spaces stay visible. */
const char = (code: number) => String.fromCodePoint(code);
const packLabel = (label: string, units: number) =>
  pack({
    product: { ...GATORADE, visible_text: `GATORADE LEMON LIME ${label} 20 FL OZ` },
    quantity_evidence: { ...PACK, label_text: label, units_per_package: units, after: units },
  });

/** Replies the route keeps, each read as the route reads it. */
const REPLIES: string[] = [
  // Individual items: one taken, one returned, the shelf not countable, two at once.
  reply(take()),
  reply(take({ direction: 'added', quantity_evidence: { ...ONE, before: 3, after: 4 } })),
  reply(take({ quantity_evidence: { ...ONE, before: null, after: null } })),
  reply(take({ quantity_evidence: { ...ONE, label_text: '  ' } })),
  reply(
    take({
      product: { ...LISTERINE, quantity: 2 },
      quantity_evidence: { ...ONE, packages_moved: 2, before: 4, after: 2 },
    }),
  ),
  // Quantities the route cannot check: the product and its choice stay, with no
  // quantity evidence; the review asks how many.
  reply(take({ quantity_evidence: { ...ONE, packages_moved: 2, before: 4, after: 2 } })),
  reply(take({ quantity_evidence: { ...ONE, after: 4 } })),
  reply(take({ quantity_evidence: { ...ONE, before: null } })),
  reply(take({ direction: 'uncertain' })),
  reply(take({ quantity_evidence: null })),
  reply(take({ quantity_evidence: { ...ONE, units_per_package: 2, after: 2 } })),
  reply(take({ quantity_evidence: { ...ONE, label_text: '1 bottle' } })),
  // Sealed drink packs: the printed count multiplies the packs moved.
  reply(pack()),
  reply(
    pack({
      product: { ...GATORADE, quantity: 2 },
      quantity_evidence: { ...PACK, packages_moved: 2, after: 12 },
    }),
  ),
  reply(packLabel('12 x 20 FL OZ', 12)),
  reply(packLabel('PACK OF 8', 8)),
  reply(packLabel('24 CANS', 24)),
  reply(packLabel(`${char(0xff16)} PACK`, 6)),
  reply(
    pack({
      product: { ...GATORADE, visible_text: 'GATORADE LEMON LIME 6 PACK 20 FL OZ' },
      quantity_evidence: { ...PACK, label_text: '6\tpack' },
    }),
  ),
  reply(pack({ quantity_evidence: { ...PACK, label_text: '6 BOTTLES' } })),
  reply(pack({ product: { ...GATORADE, package_type: 'box' } })),
  reply(pack({ quantity_evidence: { ...PACK, units_per_package: 12, after: 12 } })),
  reply(packLabel('6 PACK 12 BOTTLES', 6)),
  reply(packLabel('20 FL OZ', 20)),
  reply(pack({ quantity_evidence: { ...PACK, units_per_package: 1, after: 1 } })),
  reply(pack({ quantity_evidence: { ...PACK, label_text: '' } })),
  // The counted grounding rule: the choice needs its brand and a naming word read.
  reply(take({ product: { ...LISTERINE, visible_text: 'TOTAL CARE' } })),
  reply(
    take({
      product: { ...LISTERINE, name: 'Water', brand: '', visible_text: 'Water' },
      selection: { status: 'matched', inventory_item_id: ID.water },
    }),
  ),
  reply(pack({ product: { ...GATORADE, size: '12 FL OZ' } })),
  reply(take({ product: { ...LISTERINE, brand: 'Listerine Pro' } })),
  reply(take({ selection: { status: 'not_on_list', inventory_item_id: null } })),
  reply(take({ selection: { status: 'matched', inventory_item_id: ID.missing } })),
  // An identical observed transition repeated in one reply is one action; a repeat
  // with no shelf count, and a take and its return, stay separate.
  reply(take(), take()),
  reply(
    take({ quantity_evidence: { ...ONE, before: null, after: null } }),
    take({ quantity_evidence: { ...ONE, before: null, after: null } }),
  ),
  reply(
    take(),
    take({ seconds: 4, direction: 'added', quantity_evidence: { ...ONE, before: 3, after: 4 } }),
  ),
  reply(take(), take({ seconds: 2.5 })),
  // Movements that broke the counted contract but say when and which way: questions.
  reply(take(), take({ seconds: 5, quantity_evidence: { ...ONE, kind: 'guess' } })),
  reply(take({ quantity_evidence: undefined })),
  reply(take({ quantity_evidence: { ...ONE, note: 'x' } })),
  reply(take({ quantity_evidence: { ...ONE, label_text: 'x'.repeat(1201) } })),
  reply(take({ quantity_evidence: { ...ONE, before: 10_001 } })),
  reply(take({ quantity_evidence: { ...ONE, packages_moved: 0 } })),
  reply(take({ quantity_evidence: { ...ONE, packages_moved: 1.5 } })),
  // A count written with a fraction part reaches the route as the same integer.
  reply(take()).replace('"packages_moved":1,', '"packages_moved":1.0,'),
];

/** Replies the route refuses whole, so the replica must too. */
const REFUSALS = [
  reply(take(), take({ direction: 'sideways', quantity_evidence: null })),
  reply(take(), take({ seconds: undefined })),
  JSON.stringify({ movements: [take()], note: 'x' }),
  reply(...Array.from({ length: 51 }, () => take())),
  'not json',
];

/** Printed-count phrases, as `printedPackCount` reads them (null: no single count). */
const PACK_LABELS = [
  '6 PACK',
  '6-pack',
  '6pk',
  '6packs',
  '12 BOTTLES',
  '24 cans',
  '4 cartons',
  'pack of 6',
  'PACK  OF 12',
  '12 x 20 FL OZ',
  '6×16.9 fl. oz',
  '6 x 500 ml',
  '2 x 1 l',
  '12pk cans',
  '20 FL OZ',
  '60 TABLETS',
  '6 PACK 6 BOTTLES',
  '6 PACK 12 BOTTLES',
  '0 PACK',
  '06 PACK',
  'x6 pack',
  'six pack',
  '',
  `${char(0xff16)} PACK`,
  `6${char(0xa0)}PACK`,
  `6${char(0x3000)}PACK`,
];

/** Size twins only a printed size tells apart (`printedSizes`), counted as each reads them. */
const SIZE_CATALOG = roomProductCatalogSchema.parse({
  ...CATALOG,
  snapshot_id: `sha256:${'f'.repeat(64)}`,
  items: [
    { ...CATALOG.items[0]!, display_name: 'Gatorade Lemon Lime 12 fl oz' },
    {
      ...CATALOG.items[0]!,
      inventory_item_id: '66666666-6666-4666-a666-666666666666',
      canonical_item_id: '66666666-6666-4666-a666-666666666666',
      display_name: 'Gatorade Lemon Lime 20 fl. oz',
    },
    {
      ...CATALOG.items[0]!,
      inventory_item_id: '77777777-7777-4777-a777-777777777777',
      canonical_item_id: '77777777-7777-4777-a777-777777777777',
      display_name: 'Gatorade Lemon Lime 1.50 L',
    },
  ],
});
const SIZES = ['20 FL OZ', '12 fl oz', '', '1.5L', '591 mL', '20fl.oz'];

const original = process.env;
beforeAll(() => {
  process.env = {
    NODE_ENV: 'test',
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-service-role-key',
    GEMINI_API_KEY: 'contract-test-key-0000',
  };
  resetEnvCache();
});
afterAll(() => {
  process.env = original;
  resetEnvCache();
});

async function example(catalog: typeof CATALOG, model: string) {
  const request = catalogClipReadingRequest(model, FRAMES, catalog, OPTIONS);
  let body: unknown;
  await completeStructured(request, {
    fetchImpl: (_url, init) => {
      if (typeof init.body !== 'string') throw new Error('expected JSON request');
      body = JSON.parse(init.body);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model,
            choices: [{ finish_reason: 'stop', message: { content: '{"movements":[]}' } }],
          }),
          { status: 200 },
        ),
      );
    },
  });
  return {
    catalog,
    frames: FRAMES,
    sampling: SAMPLING,
    request: body,
    model_id: clipModelId(model),
    policy_id: catalogClipPolicyId(model, SAMPLING, catalog, undefined, OPTIONS),
  };
}

function read(text: string, catalog = CATALOG) {
  return { text, answer: parseCatalogClipReading(text, catalog, OPTIONS) };
}

describe('the counted room-catalog evaluation contract', () => {
  it('matches what the route sends and reads for room-catalog-v2', async () => {
    const model = getEnv().CAMERA_RECOGNITION_MODEL;
    if (!model) throw new Error('missing default model');
    const empty = { ...CATALOG, items: [] };
    for (const text of REFUSALS) {
      expect(() => parseCatalogClipReading(text, CATALOG, OPTIONS)).toThrow(
        ClipReadingMalformedError,
      );
    }
    const replies = REPLIES.map((text) => read(text));
    // Both outcomes of each rule are exercised, so neither side passes by never acting.
    const products = replies.flatMap(({ answer }) => answer.movements.map((m) => m.product));
    expect(products.some((product) => product === null)).toBe(true);
    expect(products.some((product) => (product?.quantity ?? 0) > 1)).toBe(true);
    expect(replies.some(({ answer }) => answer.demoted > 0)).toBe(true);
    expect(replies.some(({ answer }) => answer.salvaged.length > 0)).toBe(true);
    const fixture = {
      contract: STOCK_QUANTITY_CONTRACT,
      generated_from: [
        'apps/web/lib/vision/room-product-recognition.ts',
        'apps/web/lib/vision/clip-quantity.ts',
      ],
      regenerate: REGENERATE,
      model,
      quantity_prompt: QUANTITY_PROMPT,
      catalog_prompt: COUNTED_CATALOG_PROMPT,
      schema_name: catalogClipReadingRequest(model, [], empty, OPTIONS).schemaName,
      // The empty catalog has a null-only selection; Python fills IDs for the supplied snapshot.
      response_schema: catalogClipReadingRequest(model, [], empty, OPTIONS).schema,
      selection_rule: COUNTED_CATALOG_SELECTION_RULE,
      quantity_rule: STOCK_QUANTITY_RULE,
      examples: [await example(CATALOG, model), await example(empty, model)],
      replies,
      refusals: REFUSALS,
      pack_counts: PACK_LABELS.map((label) => ({ label, count: printedPackCount(label) })),
      grounding: [
        {
          catalog: GROUNDING_CATALOG,
          replies: GROUNDING_CASES.map(({ label, chosen }) =>
            read(
              reply({
                seconds: 1,
                direction: 'removed',
                product: { ...label, package_type: 'bottle', identity_readable: true, quantity: 1 },
                selection: { status: 'matched', inventory_item_id: chosen },
                quantity_evidence: { ...ONE, before: null, after: null },
              }),
              GROUNDING_CATALOG,
            ),
          ),
        },
        {
          catalog: SIZE_CATALOG,
          replies: SIZE_CATALOG.items.flatMap((item) =>
            SIZES.map((size) =>
              read(
                reply(
                  pack({
                    product: { ...GATORADE, size },
                    selection: { status: 'matched', inventory_item_id: item.inventory_item_id },
                  }),
                ),
                SIZE_CATALOG,
              ),
            ),
          ),
        },
      ],
    };
    await expect(`${JSON.stringify(fixture, null, 2)}\n`).toMatchFileSnapshot(CONTRACT);
  });
});
