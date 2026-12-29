import { describe, expect, it } from 'vitest';
import { CLIP_READING_JSON_SCHEMA, clipReadingRequest } from '../clip-recognition';
import { QUANTITY_EVIDENCE_JSON_SCHEMA } from '../clip-quantity';
import { ROOM_CATALOG_CONTRACT, type RoomProductCatalog } from '../room-product-catalog';
import { catalogClipReadingRequest } from '../room-product-recognition';

/**
 * PM-396 guard: the camera reader can only answer with product fields.
 *
 * Every structured-output schema `/api/agent/recognize` can send is walked to the
 * bottom. Each object must forbid extra keys, and the full JSON path of every field
 * the model may fill must equal the lists below. Paths, not bare names: an allowed
 * name such as `name` or `visible_text` reused somewhere new (say, beside a
 * movement, to describe who reached) fails here. A new output field is a privacy
 * decision (docs/foundations/biometric-audit-2026-08.md §5 and the PM-396 closeout
 * receipt), never a side effect of a reading change.
 *
 * Paths use `.key` for an object property and `[]` for an array item; the branches
 * of an `anyOf` share their parent's path.
 */
const PLAIN_READING_PATHS = [
  '$.movements',
  '$.movements[].seconds',
  '$.movements[].direction',
  '$.movements[].product',
  // What the label says about the product. `identity_readable` is whether the
  // PRODUCT's identity could be read from its label, not a person's.
  '$.movements[].product.name',
  '$.movements[].product.brand',
  '$.movements[].product.variant',
  '$.movements[].product.size',
  '$.movements[].product.package_type',
  '$.movements[].product.visible_text',
  '$.movements[].product.identity_readable',
  '$.movements[].product.quantity',
];

/** The room-list choice (room-catalog-v1 and v2). */
const ROOM_LIST_PATHS = [
  ...PLAIN_READING_PATHS,
  '$.movements[].selection',
  '$.movements[].selection.status',
  '$.movements[].selection.inventory_item_id',
];

/** The counted contract (room-catalog-v2): packages moved and shelf totals. */
const COUNTED_PATHS = [
  ...ROOM_LIST_PATHS,
  '$.movements[].quantity_evidence',
  '$.movements[].quantity_evidence.kind',
  '$.movements[].quantity_evidence.packages_moved',
  '$.movements[].quantity_evidence.units_per_package',
  '$.movements[].quantity_evidence.label_text',
  '$.movements[].quantity_evidence.before',
  '$.movements[].quantity_evidence.after',
];

const GUARD = 'PM-396: a new camera reader output field is a privacy decision (biometric audit §5)';

/** Every keyword the schemas use. An unknown one could hide a field from this walk. */
const KNOWN_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'anyOf',
  'enum',
  'minimum',
  'maximum',
]);

interface Walk {
  paths: Set<string>;
  problems: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function walk(node: unknown, path: string, into: Walk): void {
  if (!isRecord(node)) {
    into.problems.push(`${path} is not a schema object`);
    return;
  }
  for (const keyword of Object.keys(node)) {
    if (!KNOWN_KEYWORDS.has(keyword)) into.problems.push(`${path} uses unknown keyword ${keyword}`);
  }
  const isObject = node.type === 'object' || 'properties' in node;
  if (isObject) {
    if (node.additionalProperties !== false) {
      into.problems.push(`${path} does not set additionalProperties: false`);
    }
    if (!isRecord(node.properties)) {
      into.problems.push(`${path} is an object without a properties list`);
    } else {
      for (const [key, child] of Object.entries(node.properties)) {
        into.paths.add(`${path}.${key}`);
        walk(child, `${path}.${key}`, into);
      }
    }
  }
  if ('items' in node) walk(node.items, `${path}[]`, into);
  if ('anyOf' in node) {
    if (!Array.isArray(node.anyOf)) into.problems.push(`${path}.anyOf is not a list`);
    else node.anyOf.forEach((branch) => walk(branch, path, into));
  }
}

function outputPaths(schema: unknown): Walk {
  const result: Walk = { paths: new Set(), problems: [] };
  walk(schema, '$', result);
  return result;
}

const CATALOG: RoomProductCatalog = {
  contract: ROOM_CATALOG_CONTRACT,
  snapshot_id: `sha256:${'0'.repeat(64)}`,
  room_id: '00000000-0000-4000-8000-000000000001',
  truncated: false,
  items: [
    {
      inventory_item_id: '00000000-0000-4000-8000-000000000002',
      canonical_item_id: null,
      display_name: 'Hand soap',
      canonical_name: 'Hand soap',
      brand: 'Brand',
      unit_name: 'bottle',
    },
  ],
};
const EMPTY_CATALOG: RoomProductCatalog = { ...CATALOG, items: [] };

/** Every request shape the recognize route can send to the reader, with its pinned paths. */
const REQUESTS: [string, unknown, string[]][] = [
  ['plain clip reading', clipReadingRequest('model', []).schema, PLAIN_READING_PATHS],
  ['room list (v1)', catalogClipReadingRequest('model', [], CATALOG).schema, ROOM_LIST_PATHS],
  [
    'empty room list (v1)',
    catalogClipReadingRequest('model', [], EMPTY_CATALOG).schema,
    ROOM_LIST_PATHS,
  ],
  [
    'counted room list (v2)',
    catalogClipReadingRequest('model', [], CATALOG, { quantityEvidence: true }).schema,
    COUNTED_PATHS,
  ],
  [
    'empty counted room list (v2)',
    catalogClipReadingRequest('model', [], EMPTY_CATALOG, { quantityEvidence: true }).schema,
    COUNTED_PATHS,
  ],
];

describe('camera reader output carries no person field (PM-396)', () => {
  it('builds the plain reading from CLIP_READING_JSON_SCHEMA itself', () => {
    expect(REQUESTS[0]?.[1]).toBe(CLIP_READING_JSON_SCHEMA);
  });

  it.each(REQUESTS)('%s forbids extra keys at every level', (_name, schema) => {
    expect(outputPaths(schema).problems, GUARD).toEqual([]);
  });

  it.each(REQUESTS)('%s answers only on the pinned product-only paths', (_name, schema, pinned) => {
    expect([...outputPaths(schema).paths].sort(), GUARD).toEqual([...pinned].sort());
  });

  it('QUANTITY_EVIDENCE_JSON_SCHEMA forbids extra keys at every level', () => {
    expect(outputPaths(QUANTITY_EVIDENCE_JSON_SCHEMA).problems, GUARD).toEqual([]);
  });

  it('notices a new field, an allowed name in a new place and a missing additionalProperties: false', () => {
    const widened = {
      type: 'object',
      properties: {
        movements: {
          type: 'array',
          items: { type: 'object', properties: { person: {}, name: {} } },
        },
      },
      additionalProperties: false,
    };
    const walked = outputPaths(widened);
    expect(walked.paths).toContain('$.movements[].person');
    // `name` is allowed on a product, not beside a movement.
    expect(walked.paths).toContain('$.movements[].name');
    expect(PLAIN_READING_PATHS).not.toContain('$.movements[].name');
    expect(walked.problems).toEqual(['$.movements[] does not set additionalProperties: false']);
    expect(outputPaths({ type: 'object', patternProperties: {} }).problems).toContain(
      '$ uses unknown keyword patternProperties',
    );
  });
});
