import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getEnv, resetEnvCache } from '@/lib/env';
import { completeStructured } from '@/lib/gemini/client';
import { ClipReadingMalformedError, clipModelId } from '../clip-recognition';
import { ROOM_CATALOG_CONTRACT, roomProductCatalogSchema } from '../room-product-catalog';
import {
  CATALOG_PROMPT,
  CATALOG_SELECTION_RULE,
  catalogClipPolicyId,
  catalogClipReadingRequest,
  parseCatalogClipReading,
} from '../room-product-recognition';
import { GROUNDING_CASES, GROUNDING_CATALOG, groundingReply } from './catalog-grounding-cases';

// A separate extension fixture keeps the original no-catalog comparison intact.
const CONTRACT = '../../../../../fixtures/camera/room-product-recognition-contract.json';
const REGENERATE =
  'npm --workspace @procuremate/web run test -- --run lib/vision/__tests__/room-product-recognition-contract.test.ts --update';
const FRAMES = [
  { t: 0.25, jpeg_b64: 'AAAA' },
  { t: 0.35, jpeg_b64: 'BBBB' },
];
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const CATALOG = roomProductCatalogSchema.parse({
  // Parse scrambled keys: Zod's field order is the order sent and hashed.
  items: [
    {
      unit_name: 'bottle',
      brand: 'A & B',
      canonical_name: 'Cough Syrup',
      display_name: 'Cough Syrup — 250 mL',
      canonical_item_id: null,
      inventory_item_id: '22222222-2222-4222-8222-222222222222',
    },
    {
      inventory_item_id: '33333333-3333-4333-8333-333333333333',
      canonical_item_id: '44444444-4444-4444-8444-444444444444',
      display_name: 'Cough Syrup — 500 mL',
      canonical_name: 'Cough Syrup',
      brand: 'A & B',
      unit_name: 'bottle',
    },
  ],
  truncated: false,
  room_id: '11111111-1111-4111-8111-111111111111',
  snapshot_id: `sha256:${'c'.repeat(64)}`,
  contract: ROOM_CATALOG_CONTRACT,
});
const PRODUCT = {
  name: 'Cough Syrup',
  brand: 'A & B',
  variant: '',
  size: '250 mL',
  package_type: 'bottle',
  visible_text: 'A & B Cough Syrup 250 mL',
  identity_readable: true,
  quantity: 2,
};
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
  const request = catalogClipReadingRequest(model, FRAMES, catalog);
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
    policy_id: catalogClipPolicyId(model, SAMPLING, catalog),
  };
}

describe('the optional frozen room-catalog evaluation contract', () => {
  it('matches the production extension without rewriting the baseline fixture', async () => {
    const model = getEnv().CAMERA_RECOGNITION_MODEL;
    if (!model) throw new Error('missing default model');
    const empty = { ...CATALOG, items: [] };
    const response = (
      status: string,
      id: string | null,
      product: typeof PRODUCT | null = PRODUCT,
    ) =>
      JSON.stringify({
        movements: [
          {
            seconds: 1,
            direction: 'removed',
            product,
            selection: { status, inventory_item_id: id },
          },
        ],
      });
    const take = JSON.parse(response('matched', CATALOG.items[0]!.inventory_item_id)) as {
      movements: object[];
    };
    // A movement Gemini named with an empty string (production, 2026-10-12): the
    // route keeps its moment as a question and every valid movement beside it.
    const unnamed = {
      seconds: 3.5,
      direction: 'removed',
      product: { ...PRODUCT, name: '', identity_readable: false },
      selection: { status: 'uncertain', inventory_item_id: null },
    };
    const replies = [
      response('matched', CATALOG.items[0]!.inventory_item_id),
      response('matched', '55555555-5555-4555-8555-555555555555'),
      response('matched', CATALOG.items[0]!.inventory_item_id, null),
      response('not_on_list', null),
      response('uncertain', null),
      JSON.stringify({ movements: [...take.movements, unnamed] }),
      JSON.stringify({ movements: [unnamed] }),
      JSON.stringify({ movements: [{ ...unnamed, product: { ...PRODUCT, quantity: 0 } }] }),
      JSON.stringify({ movements: [{ ...unnamed, selection: undefined, note: 'x' }] }),
    ].map((text) => ({ text, answer: parseCatalogClipReading(text, CATALOG) }));
    // Replies the route still refuses whole, so the replica must too: a broken
    // movement with no time or no direction cannot be asked about, and a fault
    // outside the movements leaves nothing to keep.
    const refusals = [
      JSON.stringify({ movements: [...take.movements, { ...unnamed, direction: 'sideways' }] }),
      JSON.stringify({ movements: [...take.movements, { ...unnamed, seconds: undefined }] }),
      JSON.stringify({ movements: [...take.movements, 'removed'] }),
      JSON.stringify({ movements: take.movements, note: 'x' }),
    ];
    for (const text of refusals) {
      expect(() => parseCatalogClipReading(text, CATALOG)).toThrow(ClipReadingMalformedError);
    }
    const fixture = {
      contract: ROOM_CATALOG_CONTRACT,
      generated_from: 'apps/web/lib/vision/room-product-recognition.ts',
      regenerate: REGENERATE,
      model,
      prompt_suffix: CATALOG_PROMPT,
      schema_name: catalogClipReadingRequest(model, [], empty).schemaName,
      // The empty catalog has a null-only selection; Python fills IDs for the supplied snapshot.
      response_schema: catalogClipReadingRequest(model, [], empty).schema,
      examples: [await example(CATALOG, model), await example(empty, model)],
      replies,
      refusals,
      // The route's own grounding of a matched choice (CATALOG_SELECTION_RULE): the
      // Python replica implements the rule this tag names and must give these answers.
      selection_rule: CATALOG_SELECTION_RULE,
      grounding: {
        catalog: GROUNDING_CATALOG,
        replies: GROUNDING_CASES.map(({ label, chosen }) => {
          const text = groundingReply(label, chosen);
          return { text, answer: parseCatalogClipReading(text, GROUNDING_CATALOG) };
        }),
      },
    };
    await expect(`${JSON.stringify(fixture, null, 2)}\n`).toMatchFileSnapshot(CONTRACT);
  });
});
