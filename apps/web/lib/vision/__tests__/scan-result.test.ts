import { describe, expect, it } from 'vitest';
import { normalizeScanResult } from '../scan-result';

describe('normalizeScanResult', () => {
  it('uses code matches, merges code fields, and defaults missing units', () => {
    const result = normalizeScanResult({
      engine: 'roboflow',
      items: [
        {
          product_name: 'blurry label',
          quantity: 3,
          canonical_codes: ['001', '001'],
          visible_codes: ['002'],
          suggestion: { id: 'p1', name: 'Correct product', score: 0.99, via: 'code' },
        },
      ],
    });
    expect(result.items[0]).toMatchObject({
      name: 'Correct product',
      quantity: 3,
      unit: 'each',
      codes: ['001', '002'],
    });
  });

  it('keeps unknown quantities null and marks non-high counts low', () => {
    const result = normalizeScanResult({
      items: [{ name: 'Unknown', quantity: '', unit_name: '', count_confidence: 'medium' }],
    });
    expect(result.items[0]).toMatchObject({ quantity: null, unit: 'each', countConfidence: 'low' });
  });

  it('rejects malformed envelopes', () => {
    expect(() => normalizeScanResult({ items: 'nope' })).toThrow('Invalid scan response');
  });

  it('maps learned aliases to the installed mobile name-match enum', () => {
    expect(
      normalizeScanResult({
        engine: 'claude',
        items: [
          {
            name: 'gloves',
            quantity: null,
            count_confidence: 'high',
            suggestion: { id: 'p1', name: 'Nitrile Gloves', score: 0.95, via: 'alias' },
          },
        ],
      }),
    ).toMatchObject({
      engine: 'claude',
      items: [
        {
          quantity: null,
          countConfidence: 'low',
          suggestion: { id: 'p1', score: 0.95, via: 'name' },
        },
      ],
    });
  });
});
