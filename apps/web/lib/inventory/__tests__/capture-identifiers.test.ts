import { describe, expect, it } from 'vitest';

import {
  classifyCapturedCode,
  planIdentifierCaptures,
  type StoredIdentifierRow,
} from '../capture-identifiers';

const ITEM = '11111111-1111-1111-1111-111111111111';
const OTHER_ITEM = '22222222-2222-2222-2222-222222222222';

function stored(value: string, canonicalItemId: string): StoredIdentifierRow {
  return { canonical_item_id: canonicalItemId, identifier_value: value };
}

describe('classifyCapturedCode', () => {
  it('classifies digit codes by length like the resolve_identifier RPC', () => {
    expect(classifyCapturedCode('012345678905')).toBe('upc'); // 12
    expect(classifyCapturedCode('4006381333931')).toBe('ean'); // 13
    expect(classifyCapturedCode('10012345678902')).toBe('gtin'); // 14
    expect(classifyCapturedCode('12345678901')).toBe('ndc'); // 11
    expect(classifyCapturedCode('01234565')).toBe('upc'); // 8 → UPC-E
  });

  it('ignores dashes and spaces when sizing a digit code', () => {
    // NDC printed with its usual dashes: 11 digits once separators go.
    expect(classifyCapturedCode('12345-6789-01')).toBe('ndc');
    expect(classifyCapturedCode('012 345 678 905')).toBe('upc');
  });

  it('classifies alphanumeric part numbers as mpn', () => {
    expect(classifyCapturedCode('HX-750-B2')).toBe('mpn');
    expect(classifyCapturedCode('A1234')).toBe('mpn');
  });

  it('rejects shapes that are not product identity', () => {
    expect(classifyCapturedCode('')).toBeNull();
    expect(classifyCapturedCode('1234567')).toBeNull(); // 7 digits — no code is that
    expect(classifyCapturedCode('ABCDEF')).toBeNull(); // letters only — a word, not a code
    expect(classifyCapturedCode('AB')).toBeNull(); // too short for a SKU
  });
});

describe('planIdentifierCaptures', () => {
  it('plans an insert for every new code, typed for the identifiers table', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905', 'HX-750-B2'],
      stored: [],
    });
    expect(plan.inserts).toEqual([
      { identifierType: 'upc', value: '012345678905' },
      { identifierType: 'mpn', value: 'HX-750-B2' },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  it('supports several codes for one item (retail barcode + MPN + pack variant)', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905', '10012345678902', 'HX-750-B2'],
      stored: [],
    });
    expect(plan.inserts.map((i) => i.identifierType)).toEqual(['upc', 'gtin', 'mpn']);
  });

  it('never re-inserts a code the item already carries — replays are no-ops', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905'],
      stored: [stored('012345678905', ITEM)],
    });
    expect(plan.inserts).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });

  it('skips a code owned by a DIFFERENT item and reports it as a conflict', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905'],
      stored: [stored('012345678905', OTHER_ITEM)],
    });
    expect(plan.inserts).toEqual([]);
    expect(plan.conflicts).toEqual([
      { value: '012345678905', existingCanonicalItemId: OTHER_ITEM },
    ]);
  });

  it('treats a code mapped to both this item and another as a conflict, not a dupe', () => {
    // e.g. stored globally as upc → other item, and as an org custom code → ours.
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905'],
      stored: [stored('012345678905', ITEM), stored('012345678905', OTHER_ITEM)],
    });
    expect(plan.inserts).toEqual([]);
    expect(plan.conflicts).toEqual([
      { value: '012345678905', existingCanonicalItemId: OTHER_ITEM },
    ]);
  });

  it('handles new, stored, and conflicting codes in one scan', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905', '4006381333931', 'HX-750-B2'],
      stored: [stored('012345678905', ITEM), stored('4006381333931', OTHER_ITEM)],
    });
    expect(plan.inserts).toEqual([{ identifierType: 'mpn', value: 'HX-750-B2' }]);
    expect(plan.conflicts).toEqual([
      { value: '4006381333931', existingCanonicalItemId: OTHER_ITEM },
    ]);
  });

  it('dedupes repeats of the same code within one scan', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['012345678905', '012345678905'],
      stored: [],
    });
    expect(plan.inserts).toEqual([{ identifierType: 'upc', value: '012345678905' }]);
  });

  it('re-validates through canonicalCodes: noise prefixes are stripped, junk dropped', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      // "(01)" GS1 prefix and "REF" label noise strip to real codes; the lot
      // number and free text are not identity and must not be stored.
      codes: ['(01)10012345678902', 'REF: HX-750-B2', 'LOTNUMBERX', 'best by 2027'],
      stored: [],
    });
    expect(plan.inserts).toEqual([
      { identifierType: 'gtin', value: '10012345678902' },
      { identifierType: 'mpn', value: 'HX-750-B2' },
    ]);
  });

  it('compares against stored values by the STRIPPED code the reader queries with', () => {
    const plan = planIdentifierCaptures({
      canonicalItemId: ITEM,
      codes: ['(01)10012345678902'],
      stored: [stored('10012345678902', ITEM)],
    });
    expect(plan.inserts).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });

  it('returns an empty plan for an empty or code-less scan', () => {
    expect(planIdentifierCaptures({ canonicalItemId: ITEM, codes: [], stored: [] })).toEqual({
      inserts: [],
      conflicts: [],
    });
  });
});
