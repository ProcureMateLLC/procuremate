import { describe, expect, it } from 'vitest';
import { TOUR_COMPLETED_KEY, tourCompletedFrom } from '../completion';

describe('tourCompletedFrom', () => {
  it('returns the ISO stamp when the metadata carries one', () => {
    expect(tourCompletedFrom({ [TOUR_COMPLETED_KEY]: '2026-08-18T17:00:00.000Z' })).toBe(
      '2026-08-18T17:00:00.000Z',
    );
  });

  it('returns null for missing, empty, or non-string values', () => {
    expect(tourCompletedFrom({})).toBeNull();
    expect(tourCompletedFrom({ [TOUR_COMPLETED_KEY]: '' })).toBeNull();
    expect(tourCompletedFrom({ [TOUR_COMPLETED_KEY]: 1 })).toBeNull();
    expect(tourCompletedFrom({ [TOUR_COMPLETED_KEY]: null })).toBeNull();
  });

  it('tolerates a missing or non-object metadata bag', () => {
    expect(tourCompletedFrom(undefined)).toBeNull();
    expect(tourCompletedFrom(null)).toBeNull();
    expect(tourCompletedFrom('nope')).toBeNull();
  });
});
