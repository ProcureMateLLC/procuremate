import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { roomProductCatalogSchema } from '../room-product-catalog';
import {
  catalogClipPolicyId,
  catalogClipReadingRequest,
  parseCatalogClipReading,
} from '../room-product-recognition';

const ITEM = '11111111-1111-4111-a111-111111111111';
const CATALOG = roomProductCatalogSchema.parse({
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  room_id: '22222222-2222-4222-a222-222222222222',
  truncated: false,
  items: [
    {
      inventory_item_id: ITEM,
      canonical_item_id: ITEM,
      display_name: 'Gatorade Lemon Lime',
      canonical_name: 'Gatorade Lemon Lime',
      brand: 'Gatorade',
      unit_name: 'bottle',
    },
  ],
});
const OPTIONS = { quantityEvidence: true } as const;
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const PRODUCT = {
  name: 'Gatorade',
  brand: '',
  variant: 'Lemon Lime',
  size: '20 FL OZ',
  package_type: 'bottle',
  visible_text: 'Gatorade Lemon Lime 6 BOTTLES 20 FL OZ',
  identity_readable: true,
  quantity: 1,
};
const EVIDENCE = {
  kind: 'beverage_pack',
  packages_moved: 1,
  units_per_package: 6,
  label_text: '6 BOTTLES',
  before: 0,
  after: 6,
};
const movement = (overrides: Record<string, unknown> = {}) => ({
  seconds: 2,
  direction: 'added',
  product: PRODUCT,
  selection: { status: 'matched', inventory_item_id: ITEM },
  quantity_evidence: EVIDENCE,
  ...overrides,
});

it('does not assume the catalog brand when only a generic product label was read', () => {
  const catalog = {
    ...CATALOG,
    items: [
      { ...CATALOG.items[0]!, display_name: 'Acme Water', canonical_name: 'Water', brand: 'Acme' },
    ],
  };
  const text = JSON.stringify({
    movements: [
      movement({
        product: {
          ...PRODUCT,
          name: 'Water',
          brand: '',
          variant: '',
          size: '',
          visible_text: 'Water',
        },
        quantity_evidence: {
          kind: 'individual',
          packages_moved: 1,
          units_per_package: 1,
          label_text: '',
          before: 0,
          after: 1,
        },
      }),
    ],
  });
  expect(
    parseCatalogClipReading(text, catalog, OPTIONS).movements[0]?.catalog_selection.status,
  ).toBe('uncertain');
});

// The same reply fixtures are read by the real Helper parser, so a provider
// quantity can never be multiplied a second time crossing the language seam.
it('exports the counted wire replies accepted by the production Helper', async () => {
  const cases = [
    movement(),
    movement({
      product: { ...PRODUCT, quantity: 2 },
      quantity_evidence: { ...EVIDENCE, packages_moved: 2, after: 12 },
    }),
    movement({
      direction: 'removed',
      product: { ...PRODUCT, quantity: 1 },
      quantity_evidence: {
        kind: 'individual',
        packages_moved: 1,
        units_per_package: 1,
        label_text: '',
        before: 1,
        after: 0,
      },
    }),
    movement({ quantity_evidence: { ...EVIDENCE, before: null, after: null } }),
    movement({ quantity_evidence: { ...EVIDENCE, units_per_package: 12 } }),
    movement({ selection: { status: 'not_on_list', inventory_item_id: null } }),
    movement({
      product: null,
      quantity_evidence: null,
      selection: { status: 'uncertain', inventory_item_id: null },
    }),
  ].map((value) => {
    const text = JSON.stringify({ movements: [value] });
    return { text, answer: parseCatalogClipReading(text, CATALOG, OPTIONS) };
  });
  const fixture = { contract: 'room-catalog-v2', catalog: CATALOG, cases };
  await expect(`${JSON.stringify(fixture, null, 2)}\n`).toMatchFileSnapshot(
    '../../../../../fixtures/camera/counted-stock-contract.json',
  );
});
function read(...movements: ReturnType<typeof movement>[]) {
  return parseCatalogClipReading(JSON.stringify({ movements }), CATALOG, OPTIONS);
}

describe('camera stock quantities', () => {
  it('counts the six bottles in one labeled drink pack', () => {
    const observed = read(movement()).movements[0];
    expect(observed?.product?.quantity).toBe(6);
    expect(observed?.product?.package_type).toBe('bottle');
    expect(observed?.quantity_evidence).toEqual(EVIDENCE);
  });

  it('multiplies two physical packs by their readable six-bottle label', () => {
    const observed = read(
      movement({
        product: { ...PRODUCT, quantity: 2 },
        quantity_evidence: { ...EVIDENCE, packages_moved: 2, after: 12 },
      }),
    ).movements[0];
    expect(observed?.product?.quantity).toBe(12);
  });

  it.each([1, 3])('keeps a take and return of %i separate products in stock units', (quantity) => {
    const product = { ...PRODUCT, quantity };
    const evidence = {
      kind: 'individual',
      packages_moved: quantity,
      units_per_package: 1,
      label_text: '',
      before: quantity,
      after: 0,
    };
    const result = read(
      movement({ direction: 'removed', product, quantity_evidence: evidence }),
      movement({
        seconds: 4,
        product,
        quantity_evidence: { ...evidence, before: 0, after: quantity },
      }),
    );
    expect(result.movements.map((value) => [value.direction, value.product?.quantity])).toEqual([
      ['removed', quantity],
      ['added', quantity],
    ]);
  });

  it('does not turn the tablets printed on a vitamin bottle into stock units', () => {
    const result = read(
      movement({
        product: {
          ...PRODUCT,
          name: 'Valerian Root',
          variant: '',
          size: '60 TABLETS',
          visible_text: 'Valerian Root 60 TABLETS',
          quantity: 1,
        },
        quantity_evidence: {
          kind: 'individual',
          packages_moved: 1,
          units_per_package: 1,
          label_text: '',
          before: 0,
          after: 1,
        },
        selection: { status: 'not_on_list', inventory_item_id: null },
      }),
    );
    expect(result.movements[0]?.product?.quantity).toBe(1);
    expect(result.movements[0]?.catalog_selection.status).toBe('not_on_list');
  });

  it('keeps a clearly counted movement reviewable when the whole shelf is occluded', () => {
    const result = read(
      movement({ quantity_evidence: { ...EVIDENCE, before: null, after: null } }),
    );
    expect(result.movements[0]?.product?.quantity).toBe(6);
    expect(result.movements[0]?.quantity_evidence?.before).toBeNull();
  });

  it('does not accept a room choice unsupported by the product label', () => {
    const result = read(
      movement({
        product: {
          ...PRODUCT,
          name: 'ULTRA MAX',
          variant: '',
          size: '',
          package_type: 'each',
          visible_text: 'ULTRA MAX',
        },
        quantity_evidence: {
          kind: 'individual',
          packages_moved: 1,
          units_per_package: 1,
          label_text: '',
          before: 0,
          after: 1,
        },
      }),
    );
    expect(result.movements[0]?.product?.name).toBe('ULTRA MAX');
    expect(result.movements[0]?.catalog_selection.status).toBe('uncertain');
  });

  it('distinguishes the printed size even when brand and flavor are identical', () => {
    const smaller = { ...CATALOG.items[0]!, display_name: 'Gatorade Lemon Lime 12 fl oz' };
    const larger = {
      ...smaller,
      inventory_item_id: '44444444-4444-4444-a444-444444444444',
      display_name: 'Gatorade Lemon Lime 20 fl oz',
    };
    const catalog = { ...CATALOG, items: [smaller, larger] };
    const result = parseCatalogClipReading(
      JSON.stringify({ movements: [movement()] }),
      catalog,
      OPTIONS,
    );
    expect(result.movements[0]?.catalog_selection.status).toBe('uncertain');
  });

  it.each([
    { ...EVIDENCE, label_text: '' },
    { ...EVIDENCE, label_text: '12 BOTTLES', units_per_package: 12, after: 12 },
    { ...EVIDENCE, label_text: '20 FL OZ', units_per_package: 20, after: 20 },
    { ...EVIDENCE, units_per_package: 2, after: 2 },
    { ...EVIDENCE, after: 7 },
    { ...EVIDENCE, before: null },
    { ...EVIDENCE, packages_moved: 2, after: 12 },
    null,
  ])(
    'keeps the product and its choice but proposes no stock for an unchecked quantity: %j',
    (quantity_evidence) => {
      // keeps-identity-v2: the review card names the product and asks how many.
      const reading = read(movement({ quantity_evidence }));
      const observed = reading.movements[0];
      expect(observed?.product).toEqual(PRODUCT); // the model's own package count
      expect(observed?.catalog_selection.status).toBe('matched');
      expect(observed?.quantity_evidence).toBeNull();
      expect(reading.quantityUnchecked).toBe(1);
    },
  );

  it('does not apply the same observed shelf transition twice in one reply', () => {
    const result = read(movement(), movement());
    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]?.product?.quantity).toBe(6);
  });

  it('requests the same quantity shape that it consumes', () => {
    const request = catalogClipReadingRequest(
      'model',
      [
        { t: 0, jpeg_b64: 'AAAA' },
        { t: 3, jpeg_b64: 'BBBB' },
      ],
      CATALOG,
      OPTIONS,
    );
    expect(z.fromJSONSchema(request.schema).safeParse({ movements: [movement()] }).success).toBe(
      true,
    );
  });

  it('keeps strict installed-Helper responses unchanged until they negotiate quantities', () => {
    const { seconds, direction, product, selection } = movement();
    const legacy = { seconds, direction, product, selection };
    const [observed] = parseCatalogClipReading(
      JSON.stringify({ movements: [legacy] }),
      CATALOG,
    ).movements;
    expect(observed?.product?.quantity).toBe(1);
    expect(observed).not.toHaveProperty('quantity_evidence');
  });

  it('binds the new policy to the rules, while the room list remains request data', () => {
    const other = { ...CATALOG, snapshot_id: `sha256:${'b'.repeat(64)}`, items: [] };
    const current = catalogClipPolicyId('model', SAMPLING, CATALOG, undefined, OPTIONS);
    expect(current).toBe(catalogClipPolicyId('model', SAMPLING, other, undefined, OPTIONS));
    expect(current).not.toBe(catalogClipPolicyId('model', SAMPLING, CATALOG));
  });
});
