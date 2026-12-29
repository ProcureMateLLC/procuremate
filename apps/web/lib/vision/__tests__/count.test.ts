import { describe, expect, it } from 'vitest';
import {
  coerceCountConfidence,
  resolveCount,
  resolveCountConfidence,
  toNonNegInt,
  toStringArray,
} from '../count';

describe('resolveCount — enumerate-then-tally (shared VLM count resolver)', () => {
  it('trusts an explicit count with no enumeration', () => {
    expect(resolveCount(3, undefined)).toEqual({ quantity: 3, count_confidence: 'high' });
  });

  it('is high-confidence when the enumeration length matches the count', () => {
    expect(resolveCount(2, ['a', 'b'])).toEqual({ quantity: 2, count_confidence: 'high' });
  });

  it('flags low when the enumeration disagrees with the explicit count', () => {
    expect(resolveCount(2, ['a', 'b', 'c'])).toEqual({ quantity: 2, count_confidence: 'low' });
  });

  it('derives the count from the enumeration when no explicit count, flagged low', () => {
    expect(resolveCount(undefined, ['a', 'b', 'c'])).toEqual({
      quantity: 3,
      count_confidence: 'low',
    });
  });

  it('keeps an absent or unreadable count unknown', () => {
    expect(resolveCount(undefined, undefined)).toEqual({ quantity: null, count_confidence: 'low' });
    expect(resolveCount('not-a-number', [])).toEqual({ quantity: null, count_confidence: 'low' });
  });

  it('preserves explicit uncertainty even when a few units can be enumerated', () => {
    expect(resolveCount(null, ['left', 'front'])).toEqual({
      quantity: null,
      count_confidence: 'low',
    });
    expect(resolveCount(' ', [])).toEqual({ quantity: null, count_confidence: 'low' });
  });

  it('rejects negative / non-finite counts (remain unknown)', () => {
    expect(resolveCount(-4, undefined)).toEqual({ quantity: null, count_confidence: 'low' });
    expect(resolveCount(Infinity, undefined)).toEqual({ quantity: null, count_confidence: 'low' });
  });

  it('rounds a fractional explicit count', () => {
    expect(resolveCount(2.6, undefined)).toEqual({ quantity: 3, count_confidence: 'high' });
  });

  it('accepts a numeric string count', () => {
    expect(resolveCount('4', undefined)).toEqual({ quantity: 4, count_confidence: 'high' });
  });
});

describe('coerceCountConfidence — prefer a model-provided verdict', () => {
  it('passes through the canonical values', () => {
    expect(coerceCountConfidence('high')).toBe('high');
    expect(coerceCountConfidence('low')).toBe('low');
  });

  it('returns null for anything else so the caller derives it', () => {
    expect(coerceCountConfidence(undefined)).toBeNull();
    expect(coerceCountConfidence('medium')).toBeNull();
    expect(coerceCountConfidence(1)).toBeNull();
    expect(coerceCountConfidence(null)).toBeNull();
  });
});

describe('resolveCountConfidence — objective verdict is authoritative', () => {
  const hi = { quantity: 3, count_confidence: 'high' as const };
  const lo = { quantity: 3, count_confidence: 'low' as const };

  it('a model "high" CANNOT override an enumeration disagreement', () => {
    expect(resolveCountConfidence('high', lo, 3)).toBe('low');
  });
  it('a model "high" CANNOT override a fabricated count (final != resolved)', () => {
    // resolved 0 floored to 1 by the caller — a fabricated count is never confident.
    expect(resolveCountConfidence('high', { quantity: 0, count_confidence: 'high' }, 1)).toBe(
      'low',
    );
  });
  it('a model "low" downgrades an otherwise-high verdict', () => {
    expect(resolveCountConfidence('low', hi, 3)).toBe('low');
  });
  it('a model "high" confirms a high verdict', () => {
    expect(resolveCountConfidence('high', hi, 3)).toBe('high');
  });
  it('falls back to the derived verdict when the model gives none', () => {
    expect(resolveCountConfidence(undefined, hi, 3)).toBe('high');
    expect(resolveCountConfidence('garbage', hi, 3)).toBe('high');
  });
});

describe('coercion helpers', () => {
  it('toNonNegInt rounds, rejects negatives / non-finite / non-numeric', () => {
    expect(toNonNegInt(2.4)).toBe(2);
    expect(toNonNegInt('3')).toBe(3);
    expect(toNonNegInt(-1)).toBeNull();
    expect(toNonNegInt(Infinity)).toBeNull();
    expect(toNonNegInt('x')).toBeNull();
  });

  it('toStringArray keeps trimmed strings/numbers, drops the rest', () => {
    expect(toStringArray(['a', ' b ', 3, '', null, undefined])).toEqual(['a', 'b', '3']);
    expect(toStringArray('not-an-array')).toEqual([]);
  });
});
