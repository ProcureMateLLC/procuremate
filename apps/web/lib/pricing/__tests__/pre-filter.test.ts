// apps/web/lib/pricing/__tests__/pre-filter.test.ts
import { describe, it, expect } from 'vitest';
import { parsePreFilterResponse } from '../pre-filter';

describe('parsePreFilterResponse', () => {
  it('returns likely: true on clear match', () => {
    const result = parsePreFilterResponse('{"likely": true, "reason": "sells medical supplies"}');
    expect(result).toEqual({ likely: true, reason: 'sells medical supplies' });
  });

  it('returns likely: false on clear mismatch', () => {
    const result = parsePreFilterResponse('{"likely": false, "reason": "automotive parts only"}');
    expect(result).toEqual({ likely: false, reason: 'automotive parts only' });
  });

  it('defaults to likely: true on malformed JSON', () => {
    expect(parsePreFilterResponse('not json')).toEqual({
      likely: true,
      reason: 'parse failed — defaulting to likely',
    });
  });

  it('defaults to likely: true when likely field is absent', () => {
    expect(parsePreFilterResponse('{"reason": "unclear"}')).toEqual({
      likely: true,
      reason: 'unclear',
    });
  });

  it('extracts JSON from prose-wrapped response', () => {
    const text = 'My analysis: {"likely": false, "reason": "no match"} end';
    expect(parsePreFilterResponse(text).likely).toBe(false);
  });
});
