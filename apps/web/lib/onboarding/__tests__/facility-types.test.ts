import { describe, it, expect } from 'vitest';
import { ALL_VERTICALS, VERTICAL_CONFIGS } from '@procuremate/shared-types';
import {
  FACILITY_TYPES,
  FACILITY_TYPE_IDS,
  areaNounFor,
  defaultAreaFor,
  getFacilityType,
} from '../facility-types';

describe('facility-types config', () => {
  it('offers a chip for every platform vertical', () => {
    const covered = new Set(FACILITY_TYPES.map((t) => t.vertical));
    for (const vertical of ALL_VERTICALS) {
      expect(covered.has(vertical)).toBe(true);
    }
  });

  it('maps every facility type onto a real platform vertical', () => {
    for (const t of FACILITY_TYPES) {
      expect(VERTICAL_CONFIGS[t.vertical]).toBeDefined();
    }
  });

  it('gives every type at least two room suggestions', () => {
    for (const t of FACILITY_TYPES) {
      expect(t.locationSuggestions.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps ids unique and stable for existing types', () => {
    expect(new Set(FACILITY_TYPE_IDS).size).toBe(FACILITY_TYPE_IDS.length);
    expect(getFacilityType('nursing_home_ltc')?.label).toBe('Nursing home / LTC');
    expect(getFacilityType('dental_practice')?.vertical).toBe('medical_clinic');
  });

  it('keeps Other last so it reads as the fallback', () => {
    expect(FACILITY_TYPES[FACILITY_TYPES.length - 1]?.id).toBe('other');
  });

  it('calls a stock area a supply area in care and pharmacy settings', () => {
    for (const id of [
      'nursing_home_ltc',
      'assisted_living',
      'dental_practice',
      'medical_office',
      'home_health_agency',
      'pharmacy',
    ]) {
      expect(areaNounFor(getFacilityType(id))).toBe('supply area');
    }
    expect(areaNounFor(getFacilityType('restaurant'))).toBe('stock area');
    expect(areaNounFor(undefined)).toBe('stock area');
  });

  it('names a neutral default area that is never one of the specific suggestions', () => {
    expect(defaultAreaFor(undefined)).toBe('Main area');
    for (const t of FACILITY_TYPES) {
      const area = defaultAreaFor(t);
      expect(area.trim().length).toBeGreaterThan(0);
      const suggestions = t.locationSuggestions.map((s) => s.toLowerCase());
      expect(suggestions).not.toContain(area.toLowerCase());
    }
  });

  it('leads the nursing home with central supply, linen and floor closets', () => {
    expect(getFacilityType('nursing_home_ltc')?.locationSuggestions.slice(0, 3)).toEqual([
      'Central supply',
      'Linen closet',
      'Floor supply closet',
    ]);
  });

  it('never suggests a medication room, so cameras are not pointed at resident medication', () => {
    for (const id of ['nursing_home_ltc', 'assisted_living']) {
      expect(getFacilityType(id)?.locationSuggestions).not.toContain('Medication room');
    }
  });

  it('offers a restaurant its dry storage, walk-in and freezer', () => {
    expect(getFacilityType('restaurant')?.locationSuggestions).toEqual(
      expect.arrayContaining(['Dry storage', 'Walk-in cooler', 'Freezer']),
    );
  });
});
