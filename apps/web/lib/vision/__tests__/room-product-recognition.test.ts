import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  ClipReadingMalformedError,
  PRODUCTION_CLIP_POLICY,
  clipPolicyId,
  clipPrompt,
  clipReadingRequest,
  type ClipPolicy,
} from '../clip-recognition';
import { STOCK_QUANTITY_RULE } from '../clip-quantity';
import { roomProductCatalogSchema, catalogSelectionSchema } from '../room-product-catalog';
import {
  CATALOG_SELECTION_RULE,
  catalogClipPolicyId,
  catalogClipReadingRequest,
  parseCatalogClipReading,
} from '../room-product-recognition';
import { GROUNDING_CASES, GROUNDING_CATALOG, groundingReply } from './catalog-grounding-cases';

const ITEM = '11111111-1111-4111-a111-111111111111';
const CATALOG = roomProductCatalogSchema.parse({
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  room_id: '22222222-2222-4222-a222-222222222222',
  truncated: false,
  items: [
    {
      inventory_item_id: ITEM,
      canonical_item_id: '33333333-3333-4333-a333-333333333333',
      display_name: 'Leader Rubbing Alcohol 91% 16 oz',
      canonical_name: 'Rubbing Alcohol 91% 16 oz',
      brand: 'Leader',
      unit_name: 'bottle',
    },
  ],
});
const PRODUCT = {
  name: 'Rubbing Alcohol',
  brand: 'Leader',
  variant: '91%',
  size: '',
  package_type: 'bottle',
  quantity: 2,
  visible_text: 'Leader Rubbing Alcohol 91%',
  identity_readable: true,
};
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const FRAMES = [
  { t: 0, jpeg_b64: 'AAAA' },
  { t: 0.25, jpeg_b64: 'BBBB' },
];
const text = (status = 'matched', id: string | null = ITEM) =>
  JSON.stringify({
    movements: [
      {
        seconds: 0.2,
        direction: 'removed',
        product: PRODUCT,
        selection: { status, inventory_item_id: id },
      },
    ],
  });

describe('room-constrained recognition', () => {
  it.each([
    { status: 'matched', inventory_item_id: null, quantity: 1 },
    { status: 'uncertain', inventory_item_id: ITEM, quantity: 1 },
    { status: 'not_on_list', inventory_item_id: ITEM, quantity: 1 },
    { status: 'matched', inventory_item_id: ITEM, quantity: 0 },
    { status: 'matched', inventory_item_id: ITEM, quantity: MAX_INFERENCE_DELTA_QUANTITY + 1 },
  ])(
    'does not request a return shape the parser keeps only as a question: %j',
    ({ quantity, ...selection }) => {
      const request = catalogClipReadingRequest('model', FRAMES, CATALOG);
      const providerSchema = z.fromJSONSchema(request.schema);
      const reading = {
        movements: [
          { seconds: 2, direction: 'added', product: { ...PRODUCT, quantity }, selection },
        ],
      };
      const parsed = parseCatalogClipReading(JSON.stringify(reading), CATALOG);
      expect(parsed.salvaged.map(({ index }) => index)).toEqual([0]);
      expect(parsed.movements).toEqual([
        {
          seconds: 2,
          direction: 'added',
          product: null,
          catalog_selection: {
            contract: 'room-catalog-v1',
            snapshot_id: CATALOG.snapshot_id,
            status: 'uncertain',
            inventory_item_id: null,
          },
        },
      ]);
      expect(providerSchema.safeParse(reading).success).toBe(false);
    },
  );

  it.each(['matched', 'not_on_list', 'uncertain'])('can request and read a %s return', (status) => {
    const reading = {
      movements: [
        {
          seconds: 2,
          direction: 'added',
          product: { ...PRODUCT, quantity: 1 },
          selection: { status, inventory_item_id: status === 'matched' ? ITEM : null },
        },
      ],
    };
    for (const catalog of [CATALOG, { ...CATALOG, items: [] }]) {
      const request = catalogClipReadingRequest('model', FRAMES, catalog);
      expect(z.fromJSONSchema(request.schema).safeParse(reading).success).toBe(
        status !== 'matched' || catalog.items.length > 0,
      );
    }
    const [movement] = parseCatalogClipReading(JSON.stringify(reading), CATALOG).movements;
    expect(movement?.direction).toBe('added');
    expect(movement?.product?.quantity).toBe(1);
    expect(movement?.catalog_selection.status).toBe(status);
  });

  it('adds catalog context without changing the original clip or inventing label text', () => {
    const baseline = clipReadingRequest('model', FRAMES);
    const request = catalogClipReadingRequest('model', FRAMES, CATALOG);
    expect(request.content.slice(1)).toEqual(baseline.content.slice(1));
    expect(JSON.stringify(request.content[0])).toContain(ITEM);
    const [movement] = parseCatalogClipReading(text(), CATALOG).movements;
    expect(movement?.product).toEqual(PRODUCT);
    expect(movement?.catalog_selection).toEqual({
      contract: 'room-catalog-v1',
      snapshot_id: CATALOG.snapshot_id,
      status: 'matched',
      inventory_item_id: ITEM,
    });
  });

  it('turns an invented ID into an unresolved selection, retaining the observed movement', () => {
    const [movement] = parseCatalogClipReading(
      text('matched', '44444444-4444-4444-a444-444444444444'),
      CATALOG,
    ).movements;
    expect(movement?.catalog_selection.status).toBe('uncertain');
    expect(movement?.catalog_selection.inventory_item_id).toBeNull();
    expect(movement?.product?.quantity).toBe(2);
  });

  it.each(['not_on_list', 'uncertain'])('preserves %s without a forced item', (status) => {
    expect(
      parseCatalogClipReading(text(status, null), CATALOG).movements[0]?.catalog_selection.status,
    ).toBe(status);
  });

  it('abstains for empty and overflow catalogs without dropping the action', () => {
    for (const truncated of [false, true]) {
      const empty = { ...CATALOG, items: [], truncated };
      expect(
        parseCatalogClipReading(text(), empty).movements[0]?.catalog_selection.inventory_item_id,
      ).toBeNull();
      expect(catalogClipReadingRequest('model', FRAMES, empty).schema).toBeDefined();
    }
    expect(
      parseCatalogClipReading(text('not_on_list', null), { ...CATALOG, items: [], truncated: true })
        .movements[0]?.catalog_selection.status,
    ).toBe('uncertain');
  });

  it('binds catalog snapshot and prompt policy without changing baseline identity', () => {
    const before = clipPolicyId('model', SAMPLING, true);
    const policy = catalogClipPolicyId('model', SAMPLING, CATALOG);
    expect(policy).not.toBe(before);
    expect(policy).not.toBe(
      catalogClipPolicyId('model', SAMPLING, {
        ...CATALOG,
        snapshot_id: `sha256:${'b'.repeat(64)}`,
      }),
    );
    expect(clipPolicyId('model', SAMPLING, true)).toBe(before);
  });

  it('counts the movements of a broken reading and names which ones broke', () => {
    const broken = JSON.stringify({
      movements: [
        {
          seconds: 0.2,
          direction: 'removed',
          product: PRODUCT,
          selection: { status: 'matched', inventory_item_id: ITEM },
        },
        { seconds: 3.1, direction: 'sideways', product: null, selection: null },
      ],
    });
    const details = (reply: string) => {
      try {
        parseCatalogClipReading(reply, CATALOG);
      } catch (error) {
        if (error instanceof ClipReadingMalformedError) return error.details;
        throw error;
      }
      throw new Error('the reading parsed');
    };
    expect(details(broken)).toEqual({ movement_count: 2, invalid_movement_indices: [1] });
    expect(details('nope')).toEqual({ movement_count: null, invalid_movement_indices: [] });
  });

  it.each([
    {
      product: { ...PRODUCT, quantity: 0 },
      selection: { status: 'not_on_list', inventory_item_id: null },
      field: 'movements.0.product.quantity',
      code: 'too_small',
    },
    {
      product: PRODUCT,
      selection: { status: 'uncertain', inventory_item_id: ITEM },
      field: 'movements.0.selection',
      code: 'custom',
    },
    {
      product: { ...PRODUCT, 'private-label-text': 'private-value' },
      selection: { status: 'not_on_list', inventory_item_id: null },
      field: 'movements.0.product',
      code: 'unrecognized_keys',
    },
  ])('identifies a rejected return field without exposing its contents: $field', (fixture) => {
    const movement = {
      seconds: 2,
      direction: 'added',
      product: fixture.product,
      selection: fixture.selection,
    };
    const private_ = (said: string) => {
      expect(said).not.toContain('private-label-text');
      expect(said).not.toContain('private-value');
      expect(said).not.toContain(ITEM);
      expect(said).not.toContain(PRODUCT.name);
    };
    // Kept as a question: why it broke is a field path and a code.
    const { salvaged } = parseCatalogClipReading(
      JSON.stringify({ movements: [movement] }),
      CATALOG,
    );
    expect(salvaged).toEqual([{ index: 0, reason: `${fixture.field} (${fixture.code})` }]);
    private_(JSON.stringify(salvaged));
    // Refused whole once it cannot even say which way: the refusal names a field the same way.
    let failure: unknown;
    try {
      parseCatalogClipReading(
        JSON.stringify({ movements: [{ ...movement, direction: 'sideways' }] }),
        CATALOG,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ClipReadingMalformedError);
    if (!(failure instanceof ClipReadingMalformedError)) throw new Error('expected rejection');
    expect(failure.message).toContain('movements.0.direction (invalid_value)');
    private_(failure.message);
  });

  it('rejects contradictory selection shapes and duplicate catalog IDs', () => {
    expect(
      catalogSelectionSchema.safeParse({
        contract: 'room-catalog-v1',
        snapshot_id: CATALOG.snapshot_id,
        status: 'uncertain',
        inventory_item_id: ITEM,
      }).success,
    ).toBe(false);
    expect(
      roomProductCatalogSchema.safeParse({
        ...CATALOG,
        items: [CATALOG.items[0], CATALOG.items[0]],
      }).success,
    ).toBe(false);
    expect(roomProductCatalogSchema.safeParse({ ...CATALOG, truncated: true }).success).toBe(false);
  });
});

describe('unchecked quantity diagnostics', () => {
  it('counts only named products whose counted quantity could not be normalized', () => {
    const movement = {
      seconds: 0.2,
      direction: 'removed',
      product: PRODUCT,
      selection: { status: 'matched', inventory_item_id: ITEM },
      quantity_evidence: {
        kind: 'individual',
        packages_moved: 2,
        units_per_package: 1,
        label_text: '',
        before: 5,
        after: 3,
      },
    };
    const reading = parseCatalogClipReading(
      JSON.stringify({
        movements: [
          movement,
          { ...movement, seconds: 1, quantity_evidence: null },
          {
            ...movement,
            seconds: 2,
            quantity_evidence: { ...movement.quantity_evidence, after: 4 },
          },
          { ...movement, seconds: 3, product: null, quantity_evidence: null },
          { ...movement, seconds: 4, product: { ...PRODUCT, name: '' } },
        ],
      }),
      CATALOG,
      { quantityEvidence: true },
    );

    expect(reading.quantityUnchecked).toBe(2);
    // keeps-identity-v2: an unchecked count keeps the product; only its evidence goes.
    expect(reading.movements.map(({ product }) => product)).toEqual([
      PRODUCT,
      PRODUCT,
      PRODUCT,
      null,
      null,
    ]);
    expect(reading.movements.map((m) => m.quantity_evidence !== null)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(reading.salvaged.map(({ index }) => index)).toEqual([4]);
  });

  it('reports no unchecked quantities on the v1 contract', () => {
    const reading = parseCatalogClipReading(text(), CATALOG);
    expect(reading.quantityUnchecked).toBe(0);
    expect(reading.movements[0]?.product).toEqual(PRODUCT);
  });

  it.each([false, true])(
    'always reports zero on an empty reading (counted: %s)',
    (quantityEvidence) => {
      expect(
        parseCatalogClipReading('{"movements":[]}', CATALOG, { quantityEvidence })
          .quantityUnchecked,
      ).toBe(0);
    },
  );
});

describe('a count the route cannot check keeps the product and its choice (WS4-T2)', () => {
  const LISTERINE_ITEM = '44444444-4444-4444-a444-444444444444';
  const TWIN_ITEM = '55555555-5555-4555-a555-555555555555';
  const item = (inventory_item_id: string, display_name: string) => ({
    inventory_item_id,
    canonical_item_id: null,
    display_name,
    canonical_name: display_name,
    brand: 'Listerine',
    unit_name: 'bottle',
  });
  const ROOM = roomProductCatalogSchema.parse({
    ...CATALOG,
    items: [item(LISTERINE_ITEM, 'Listerine Total Care Anticavity Mouthwash')],
  });
  const LISTERINE = {
    name: 'Total Care',
    brand: 'Listerine',
    variant: '',
    size: '',
    package_type: 'bottle',
    quantity: 1,
    visible_text: 'LISTERINE TOTAL CARE ANTICAVITY MOUTHWASH',
    identity_readable: true,
  };
  const ONE = {
    kind: 'individual',
    packages_moved: 1,
    units_per_package: 1,
    label_text: '',
    before: 4,
    after: 3,
  };
  const read = (
    movement: Record<string, unknown>,
    catalog: z.infer<typeof roomProductCatalogSchema> = ROOM,
  ) =>
    parseCatalogClipReading(
      JSON.stringify({
        movements: [
          {
            seconds: 1,
            direction: 'removed',
            product: LISTERINE,
            selection: { status: 'matched', inventory_item_id: LISTERINE_ITEM },
            quantity_evidence: ONE,
            ...movement,
          },
        ],
      }),
      catalog,
      { quantityEvidence: true },
    );

  it('keeps a readable product and its grounded choice when the hand hid the count', () => {
    const reading = read({ quantity_evidence: null });
    const [movement] = reading.movements;
    expect(movement?.product).toEqual(LISTERINE);
    expect(movement?.product?.quantity).toBe(1); // the model's own package count
    expect(movement?.quantity_evidence).toBeNull();
    expect(movement?.catalog_selection).toMatchObject({
      status: 'matched',
      inventory_item_id: LISTERINE_ITEM,
    });
    expect(reading.quantityUnchecked).toBe(1);
  });

  it('keeps them when the shelf counts disagree with what moved', () => {
    const reading = read({ quantity_evidence: { ...ONE, after: 1 } });
    expect(reading.movements[0]?.product).toEqual(LISTERINE);
    expect(reading.movements[0]?.quantity_evidence).toBeNull();
    expect(reading.movements[0]?.catalog_selection.status).toBe('matched');
    expect(reading.quantityUnchecked).toBe(1);
  });

  it('keeps the product of an uncertain direction, for the Helper to ask about', () => {
    const reading = read({ direction: 'uncertain' });
    expect(reading.movements[0]?.product).toEqual(LISTERINE);
    expect(reading.movements[0]?.quantity_evidence).toBeNull();
    expect(reading.quantityUnchecked).toBe(1);
  });

  it('still demotes a near-twin choice and stamps a truncated list uncertain', () => {
    const twins = roomProductCatalogSchema.parse({
      ...ROOM,
      items: [
        ...ROOM.items,
        item(TWIN_ITEM, 'Listerine Total Care Alcohol Free Anticavity Mouthwash'),
      ],
    });
    const twin = read(
      {
        quantity_evidence: null,
        selection: { status: 'matched', inventory_item_id: TWIN_ITEM },
      },
      twins,
    );
    expect(twin.movements[0]?.product).toEqual(LISTERINE);
    expect(twin.movements[0]?.catalog_selection.status).toBe('uncertain');
    expect(twin.demoted).toBe(1);
    const truncated = read(
      { quantity_evidence: null },
      // A truncated list is sent with no items (the route's schema refuses any).
      roomProductCatalogSchema.parse({ ...ROOM, truncated: true, items: [] }),
    );
    expect(truncated.movements[0]?.product).toEqual(LISTERINE);
    expect(truncated.movements[0]?.catalog_selection.status).toBe('uncertain');
  });

  it('leaves a checked count exactly as before', () => {
    const reading = read({});
    expect(reading.movements[0]?.product).toEqual(LISTERINE);
    expect(reading.movements[0]?.quantity_evidence).toEqual(ONE);
    expect(reading.movements[0]?.catalog_selection.status).toBe('matched');
    expect(reading.quantityUnchecked).toBe(0);
  });

  it('is a new counted policy: the rule tag moved', () => {
    expect(STOCK_QUANTITY_RULE).toBe('printed-drink-pack-checked-transition-keeps-identity-v2');
    const counted = catalogClipPolicyId(
      'gemini-3.8-flash',
      SAMPLING,
      ROOM,
      PRODUCTION_CLIP_POLICY,
      { quantityEvidence: true },
    );
    // The counted policy id under printed-drink-pack-checked-transition-v1, as the
    // generated room-product-counted-contract.json recorded it at main 2ab579bd0.
    expect(counted).not.toBe(
      'sha256:0cfc77d7f3e7a133510c56e40f839d647b6a4235be0b63765684b738bcf208d4',
    );
  });
});

describe('a room-catalog reply that broke the contract in some movements only', () => {
  const unreadable = { ...PRODUCT, name: '', identity_readable: false };
  const matched = { status: 'matched', inventory_item_id: ITEM };
  const unmatched = { status: 'uncertain', inventory_item_id: null };
  const QUESTION = {
    contract: 'room-catalog-v1',
    snapshot_id: CATALOG.snapshot_id,
    status: 'uncertain',
    inventory_item_id: null,
  };

  it('keeps the valid take and asks about the movement with an empty name (2026-10-12 21:46)', () => {
    const reading = parseCatalogClipReading(
      JSON.stringify({
        movements: [
          { seconds: 0.2, direction: 'removed', product: PRODUCT, selection: matched },
          { seconds: 3.1, direction: 'removed', product: unreadable, selection: unmatched },
        ],
      }),
      CATALOG,
    );
    expect(reading.movements).toEqual([
      // Exactly what a reply holding only this movement gives.
      parseCatalogClipReading(text(), CATALOG).movements[0],
      { seconds: 3.1, direction: 'removed', product: null, catalog_selection: QUESTION },
    ]);
    expect(reading.salvaged).toEqual([
      { index: 1, reason: 'movements.1.product.name (too_small)' },
    ]);
    expect(reading.demoted).toBe(0);
  });

  it('asks about a lone movement with an empty name instead of refusing the reading (00:55)', () => {
    const reading = parseCatalogClipReading(
      JSON.stringify({
        movements: [
          { seconds: 1.4, direction: 'added', product: unreadable, selection: unmatched },
        ],
      }),
      CATALOG,
    );
    expect(reading.movements).toEqual([
      { seconds: 1.4, direction: 'added', product: null, catalog_selection: QUESTION },
    ]);
    expect(reading.salvaged.map(({ index }) => index)).toEqual([0]);
  });

  it('never keeps the choice of a broken movement, even a matched one', () => {
    for (const product of [
      { ...PRODUCT, quantity: 0 },
      { ...PRODUCT, name: '' },
    ]) {
      const reading = parseCatalogClipReading(
        JSON.stringify({
          movements: [{ seconds: 2, direction: 'removed', product, selection: matched }],
        }),
        CATALOG,
      );
      expect(reading.movements[0]?.product).toBeNull();
      expect(reading.movements[0]?.catalog_selection).toEqual(QUESTION);
      // Not a demotion: the route never judged that choice, it asked instead.
      expect(reading.demoted).toBe(0);
    }
  });

  it('asks about a movement whose only fault is its choice, keeping no label from it', () => {
    const reading = parseCatalogClipReading(
      JSON.stringify({
        movements: [{ seconds: 2, direction: 'removed', product: PRODUCT }],
      }),
      CATALOG,
    );
    expect(reading.movements).toEqual([
      { seconds: 2, direction: 'removed', product: null, catalog_selection: QUESTION },
    ]);
    expect(reading.salvaged).toEqual([
      { index: 0, reason: 'movements.0.selection (invalid_type)' },
    ]);
  });

  it('asks about every movement of a truncated list the same way', () => {
    const reading = parseCatalogClipReading(
      JSON.stringify({
        movements: [
          { seconds: 3.1, direction: 'removed', product: unreadable, selection: unmatched },
        ],
      }),
      { ...CATALOG, items: [], truncated: true },
    );
    expect(reading.movements[0]?.catalog_selection).toEqual(QUESTION);
    expect(reading.movements[0]?.product).toBeNull();
  });

  it.each([
    [
      'a direction the contract lacks',
      { seconds: 3.1, direction: 'sideways', product: null, selection: null },
    ],
    ['no time', { direction: 'removed', product: unreadable, selection: unmatched }],
    ['no direction', { seconds: 3.1, product: unreadable, selection: unmatched }],
    ['a movement that is not an object', ['removed']],
  ])('refuses the whole reading when a broken movement has %s, as before', (_label, broken) => {
    const reply = JSON.stringify({
      movements: [
        { seconds: 0.2, direction: 'removed', product: PRODUCT, selection: matched },
        broken,
      ],
    });
    expect(() => parseCatalogClipReading(reply, CATALOG)).toThrow(ClipReadingMalformedError);
  });

  it.each([
    ['not JSON', '{"movements":'],
    ['a list', '[]'],
    ['an extra key', JSON.stringify({ movements: [], note: 'x' })],
    ['movements that are not a list', JSON.stringify({ movements: 'none' })],
    [
      'more than fifty movements',
      JSON.stringify({
        movements: Array.from({ length: 51 }, () => ({
          seconds: 1,
          direction: 'removed',
          product: unreadable,
          selection: unmatched,
        })),
      }),
    ],
  ])('refuses a reply that is broken outside its movements: %s', (_label, reply) => {
    expect(() => parseCatalogClipReading(reply, CATALOG)).toThrow(ClipReadingMalformedError);
  });
});

describe("a catalog choice grounded in the reading's own words", () => {
  it.each(GROUNDING_CASES)('$name: kept $kept', ({ label, chosen, kept }) => {
    const reading = parseCatalogClipReading(groundingReply(label, chosen), GROUNDING_CATALOG);
    const [movement] = reading.movements;
    expect(movement?.catalog_selection).toEqual({
      contract: 'room-catalog-v1',
      snapshot_id: GROUNDING_CATALOG.snapshot_id,
      ...(kept
        ? { status: 'matched', inventory_item_id: chosen }
        : { status: 'uncertain', inventory_item_id: null }),
    });
    // The observation itself is never rewritten, and the route counts what it turned.
    expect(movement?.product).toMatchObject(label);
    expect(reading.demoted).toBe(kept ? 0 : 1);
  });

  it('never touches an unmatched choice or one the list already refused', () => {
    const alcoholFreeSmall = GROUNDING_CATALOG.items[1]!.inventory_item_id;
    const unmatched = JSON.parse(groundingReply(GROUNDING_CASES[0]!.label, alcoholFreeSmall)) as {
      movements: { selection: unknown }[];
    };
    for (const status of ['not_on_list', 'uncertain']) {
      unmatched.movements[0]!.selection = { status, inventory_item_id: null };
      const reading = parseCatalogClipReading(JSON.stringify(unmatched), GROUNDING_CATALOG);
      expect(reading.movements[0]?.catalog_selection.status).toBe(status);
      expect(reading.demoted).toBe(0);
    }
    const truncated = { ...GROUNDING_CATALOG, items: [], truncated: true };
    expect(
      parseCatalogClipReading(
        groundingReply(GROUNDING_CASES[0]!.label, alcoholFreeSmall),
        truncated,
      ).demoted,
    ).toBe(0);
  });

  it('is part of the catalog policy, so a changed rule is a new policy', () => {
    expect(CATALOG_SELECTION_RULE).toBe('grounded-v1');
    expect(catalogClipPolicyId('model', SAMPLING, CATALOG)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('room-constrained recognition under a policy that says the reach window', () => {
  // What promoting the reach-window hint would make production: the route then hands
  // both builders the clip's reach, and the policy id needs none.
  const policy: ClipPolicy = {
    ...PRODUCTION_CLIP_POLICY,
    prompt: `${PRODUCTION_CLIP_POLICY.prompt}\nA hand reached in from {reach_entry} to {reach_exit}.`,
  };
  const reach = { entry_s: 0.25, exit_s: 1.25 };

  it('says the window, then the room list, over the clip that policy reads', () => {
    const request = catalogClipReadingRequest('model', FRAMES, CATALOG, { policy, reach });
    const baseline = clipReadingRequest('model', FRAMES, { policy, reach });
    expect(request.content.slice(1)).toEqual(baseline.content.slice(1));
    const [prompt] = request.content;
    const said = prompt?.type === 'text' ? prompt.text : '';
    expect(said.startsWith(`${clipPrompt(true)}\nA hand reached in from t=0.3s to t=1.3s.`)).toBe(
      true,
    );
    expect(said).toContain('ROOM PRODUCT LIST');
    expect(request.schema).toEqual(catalogClipReadingRequest('model', FRAMES, CATALOG).schema);
  });

  it('is refused without the window rather than sent with its placeholders', () => {
    expect(() => catalogClipReadingRequest('model', FRAMES, CATALOG, { policy })).toThrow(
      /reach window/,
    );
  });

  it('is identified by its wording alone, with no clip to say a window for', () => {
    const id = catalogClipPolicyId('model', SAMPLING, CATALOG, policy);
    expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(id).not.toBe(catalogClipPolicyId('model', SAMPLING, CATALOG));
  });

  it('leaves production as it was when it is given neither', () => {
    expect(catalogClipPolicyId('model', SAMPLING, CATALOG, PRODUCTION_CLIP_POLICY)).toBe(
      catalogClipPolicyId('model', SAMPLING, CATALOG),
    );
    expect(catalogClipReadingRequest('model', FRAMES, CATALOG, { reach })).toEqual(
      catalogClipReadingRequest('model', FRAMES, CATALOG),
    );
    expect(
      catalogClipReadingRequest('model', FRAMES, CATALOG, { policy: PRODUCTION_CLIP_POLICY }),
    ).toEqual(catalogClipReadingRequest('model', FRAMES, CATALOG));
  });
});
