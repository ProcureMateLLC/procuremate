import { describe, it, expect } from 'vitest';
import { parseItemsJson } from '../parse-items-json';

describe('parseItemsJson', () => {
  it('parses clean JSON', () => {
    expect(parseItemsJson('{"items":[{"name":"Beans","quantity":3,"unit":"can"}]}')).toEqual({
      items: [{ name: 'Beans', quantity: 3, unit: 'can' }],
    });
  });
  it('recovers JSON wrapped in prose/fences', () => {
    const r = parseItemsJson(
      'Sure!\n```json\n{"items":[{"name":"Rice","quantity":1,"unit":"bag"}]}\n```',
    );
    expect(r.items[0]?.name).toBe('Rice');
  });
  it('returns empty items on garbage', () => {
    expect(parseItemsJson('no json here')).toEqual({ items: [] });
  });
  it('keeps a null quantity null instead of guessing (PM-294 follow-up gate)', () => {
    const r = parseItemsJson('{"items":[{"name":"Bleach","quantity":null,"unit":"bottle"}]}');
    expect(r.items[0]).toEqual({ name: 'Bleach', quantity: null, unit: 'bottle' });
  });
  it('normalizes malformed rows: drops nameless rows, coerces counts, defaults unit', () => {
    const r = parseItemsJson(
      '{"items":[{"quantity":2},{"name":"Rice","quantity":"4.9"},{"name":"Soap","quantity":-2,"unit":" bar "}]}',
    );
    expect(r).toEqual({
      items: [
        { name: 'Rice', quantity: 4, unit: 'each' },
        { name: 'Soap', quantity: null, unit: 'bar' },
      ],
    });
  });
  it('maps the model-emitted reorder_point onto the client `reorder` field', () => {
    const r = parseItemsJson(
      '{"items":[{"name":"Water","quantity":4,"unit":"case","brand":"Kirkland","reorder_point":5}]}',
    );
    // The wire field is `reorder` (not `reorder_point`) so it survives the
    // cast to the client ParsedItem, which is the only field the confirm step
    // reads.
    expect(r.items[0]).toEqual({
      name: 'Water',
      quantity: 4,
      unit: 'case',
      brand: 'Kirkland',
      reorder: 5,
    });
  });
  it('drops a non-array items payload', () => {
    expect(parseItemsJson('{"items":"nope"}')).toEqual({ items: [] });
  });
  it('keeps readable codes literal and drops non-string guesses', () => {
    expect(
      parseItemsJson(
        JSON.stringify({
          items: [
            {
              name: 'Soap',
              quantity: 2,
              visible_codes: [' 0012345678905 ', '0012345678905', 1234567, '', null],
            },
          ],
        }),
      ).items[0]?.visible_codes,
    ).toEqual(['0012345678905']);
  });

  it('requires a complete usable response for the shelf reader', () => {
    expect(() => parseItemsJson('not JSON', { requireComplete: true })).toThrow();
    expect(() =>
      parseItemsJson('{"items":[{"name":"Soap"},{"name":', { requireComplete: true }),
    ).toThrow();
    expect(() => parseItemsJson('{"items":[{"quantity":2}]}', { requireComplete: true })).toThrow();
    expect(parseItemsJson('```json\n{"items":[]}\n```', { requireComplete: true })).toEqual({
      items: [],
    });
  });
  it('keeps a valid region_box, clamps small overshoots, and strips malformed boxes', () => {
    const r = parseItemsJson(
      '{"items":[' +
        '{"name":"Beans","quantity":2,"unit":"can","region_box":[-4,20,1004,900]},' +
        '{"name":"Rice","quantity":1,"unit":"bag","region_box":[40,40,20,90]}' +
        ']}',
    );
    expect(r.items[0]).toMatchObject({ region_box: [0, 20, 1000, 900] });
    expect(r.items[1]).not.toHaveProperty('region_box');
  });
  it('preserves the existing row shape when older Claude responses omit region_box', () => {
    expect(parseItemsJson('{"items":[{"name":"Beans","quantity":3,"unit":"can"}]}')).toEqual({
      items: [{ name: 'Beans', quantity: 3, unit: 'can' }],
    });
  });
  it('ignores a stale appearance_box while normalizing the count region and preserving counts', () => {
    expect(
      parseItemsJson(
        '{"items":[{"name":"Beans","quantity":3,"unit":"can","observed_units":["left","middle","right"],"count_confidence":"high","region_box":[-4,20,1004,800],"appearance_box":[100,200,300,450]}]}',
      ).items[0],
    ).toEqual({
      name: 'Beans',
      quantity: 3,
      unit: 'can',
      count_confidence: 'high',
      region_box: [0, 20, 1000, 800],
    });
  });

  describe('truncated response salvage (max_tokens cutoff)', () => {
    it('recovers the complete rows when the response is cut mid-row', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Mouthwash","quantity":4,"unit":"bottle"},{"name":"Toothpaste","quantity":2,"unit":"tube"},{"name":"Rubbing Alco',
      );
      expect(r.items).toEqual([
        { name: 'Mouthwash', quantity: 4, unit: 'bottle' },
        { name: 'Toothpaste', quantity: 2, unit: 'tube' },
      ]);
    });
    it('recovers rows when the cut lands inside an observed_units array', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Water","quantity":3,"unit":"bottle","observed_units":["a","b","c"]},{"name":"Cans","quantity":2,"unit":"can","observed_units":["left",',
      );
      expect(r.items).toEqual([
        { name: 'Water', quantity: 3, unit: 'bottle', count_confidence: 'high' },
      ]);
    });
    it('recovers rows when the cut lands right after a complete row', () => {
      const r = parseItemsJson('{"items":[{"name":"Gauze","quantity":1,"unit":"box"}');
      expect(r.items).toEqual([{ name: 'Gauze', quantity: 1, unit: 'box' }]);
    });
    it('still returns empty when no complete row exists', () => {
      expect(parseItemsJson('{"items":[{"name":"Gau')).toEqual({ items: [] });
      expect(parseItemsJson('no json here at all')).toEqual({ items: [] });
    });
  });

  describe('enumerate-then-tally (vision photo reader)', () => {
    it('never fills an uncountable quantity with 1 or a partial enumeration', () => {
      for (const observed_units of [[], ['front', 'left']]) {
        expect(
          parseItemsJson(
            JSON.stringify({
              items: [{ name: 'Cans', quantity: null, observed_units, count_confidence: 'high' }],
            }),
          ).items[0],
        ).toMatchObject({ quantity: null, count_confidence: 'low' });
      }
    });
    it('resolves count_confidence high when the enumeration matches the count', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Water","quantity":3,"unit":"bottle","observed_units":["a","b","c"]}]}',
      );
      expect(r.items[0]).toEqual({
        name: 'Water',
        quantity: 3,
        unit: 'bottle',
        count_confidence: 'high',
      });
    });
    it('flags low when the enumeration disagrees with the count', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Cans","quantity":8,"unit":"can","observed_units":["a","b","c"]}]}',
      );
      expect(r.items[0]?.quantity).toBe(8);
      expect(r.items[0]?.count_confidence).toBe('low');
    });
    it('derives the count from the enumeration when quantity is missing', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Cans","unit":"can","observed_units":["a","b","c","d"]}]}',
      );
      expect(r.items[0]).toMatchObject({ quantity: 4, count_confidence: 'low' });
    });
    it('lets the model DOWNGRADE with no enumeration', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Rolls","quantity":6,"unit":"roll","count_confidence":"low"}]}',
      );
      expect(r.items[0]).toMatchObject({ quantity: 6, count_confidence: 'low' });
    });
    it('a model "high" CANNOT override a disagreement (raw Claude path)', () => {
      const r = parseItemsJson(
        '{"items":[{"name":"Cans","quantity":8,"unit":"can","observed_units":["a","b","c"],"count_confidence":"high"}]}',
      );
      expect(r.items[0]).toMatchObject({ quantity: 8, count_confidence: 'low' });
    });
    it('leaves the chat describe path untouched (no count_confidence, null stays null)', () => {
      const r = parseItemsJson('{"items":[{"name":"Bleach","quantity":null,"unit":"bottle"}]}');
      expect(r.items[0]).toEqual({ name: 'Bleach', quantity: null, unit: 'bottle' });
      expect(r.items[0]).not.toHaveProperty('count_confidence');
    });
  });
});
