import { describe, it, expect } from 'vitest';
import {
  normalizeVisibleCodes,
  isCanonicalCode,
  canonicalCodes,
  stripLabelNoise,
} from '../normalize';

describe('normalizeVisibleCodes', () => {
  it('handles string, array, and dict shapes', () => {
    expect(normalizeVisibleCodes('012345678905')).toEqual(['012345678905']);
    expect(normalizeVisibleCodes(['a', 'b'])).toEqual(['a', 'b']);
    expect(normalizeVisibleCodes({ upc: '012345678905', sku: 'AB-1234' })).toEqual([
      '012345678905',
      'AB-1234',
    ]);
  });
  it('parses a stringified list with single quotes', () => {
    expect(normalizeVisibleCodes("['012345678905', 'AB-1234']")).toEqual([
      '012345678905',
      'AB-1234',
    ]);
  });
  it('returns [] for empty / nullish', () => {
    expect(normalizeVisibleCodes(null)).toEqual([]);
    expect(normalizeVisibleCodes('')).toEqual([]);
    expect(normalizeVisibleCodes([])).toEqual([]);
  });
});

describe('isCanonicalCode / canonicalCodes', () => {
  it('accepts UPC/EAN/GTIN/NDC digit lengths and SKU-ish codes', () => {
    expect(isCanonicalCode('012345678905')).toBe(true); // UPC-A (12)
    expect(isCanonicalCode('4006381333931')).toBe(true); // EAN-13
    expect(isCanonicalCode('1234-5678-90')).toBe(true); // NDC dashed (10 digits)
    expect(isCanonicalCode('SKU-12345')).toBe(true);
  });
  it('rejects words and too-short codes', () => {
    expect(isCanonicalCode('water')).toBe(false);
    expect(isCanonicalCode('LOT')).toBe(false);
    expect(isCanonicalCode('AB12')).toBe(false); // too short
    expect(isCanonicalCode('')).toBe(false);
  });
  it('canonicalCodes filters a mixed list', () => {
    expect(canonicalCodes(['012345678905', 'best by jan', 'SKU-9981'])).toEqual([
      '012345678905',
      'SKU-9981',
    ]);
  });
});

describe('stripLabelNoise (PM-414)', () => {
  it('strips a leading GS1 AI so (01) yields the bare GTIN', () => {
    expect(stripLabelNoise('(01)00850027643142')).toBe('00850027643142');
    expect(stripLabelNoise('(21)SER123456')).toBe('SER123456');
  });
  it('only strips the leading AI of a chained element string (no full GS1 parse)', () => {
    expect(stripLabelNoise('(01)00850027643142(17)260101')).toBe('00850027643142(17)260101');
  });
  it('strips common label prefixes', () => {
    expect(stripLabelNoise('ITEM#MS-2X2NW')).toBe('MS-2X2NW');
    expect(stripLabelNoise('ITEM #MS-2X2NW')).toBe('MS-2X2NW');
    expect(stripLabelNoise('REF: 12345678')).toBe('12345678');
    expect(stripLabelNoise('REF12345678')).toBe('12345678');
    expect(stripLabelNoise('NDC 0069-4200-30')).toBe('0069-4200-30');
    expect(stripLabelNoise('mpn: ms-2x2nw')).toBe('ms-2x2nw');
    expect(stripLabelNoise('SKU 9981-A')).toBe('9981-A');
    expect(stripLabelNoise('#12345678')).toBe('12345678');
  });
  it('is idempotent — an already-clean code passes through unchanged', () => {
    for (const clean of ['00850027643142', 'MS-2X2NW', '012345678905', 'SKU-9981', '12345678']) {
      expect(stripLabelNoise(clean)).toBe(clean);
      expect(stripLabelNoise(stripLabelNoise(clean))).toBe(stripLabelNoise(clean));
    }
  });
  it('leaves a prefix word fused to more letters alone', () => {
    expect(stripLabelNoise('REFRIG-123')).toBe('REFRIG-123');
    expect(stripLabelNoise('SKULL-99')).toBe('SKULL-99');
  });

  it('canonicalCodes accepts the two measured false rejections, returning the stripped code', () => {
    expect(canonicalCodes(['(01)00850027643142'])).toEqual(['00850027643142']);
    expect(canonicalCodes(['ITEM#MS-2X2NW'])).toEqual(['MS-2X2NW']);
  });
  it('canonicalCodes still rejects the measured correct rejections', () => {
    expect(
      canonicalCodes(['CE', 'LOT: 81143', '2X2 IN', 'A', 'B', 'X', 'water', 'LOT', 'AB12']),
    ).toEqual([]);
  });
});
