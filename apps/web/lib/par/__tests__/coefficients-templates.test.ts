import { describe, it, expect } from 'vitest';
import { PAR_CONFIGS, parConfigFor } from '@/lib/par/coefficients';
import { recommendOrgPars } from '@/lib/par/org-pars';
import { FACILITY_TYPES } from '@/lib/onboarding/facility-types';

describe('coefficient library', () => {
  it('has a config for every facility type', () => {
    for (const t of FACILITY_TYPES) {
      expect(parConfigFor(t.id), `missing par config for ${t.id}`).toBeDefined();
    }
  });

  it('every coefficient has a positive pack size and rate', () => {
    for (const cfg of Object.values(PAR_CONFIGS)) {
      expect(cfg.coefficients.length).toBeGreaterThan(0);
      for (const c of cfg.coefficients) {
        expect(c.packSize).toBeGreaterThan(0);
        expect(c.unitsPerActivityPerDay).toBeGreaterThan(0);
      }
    }
  });
});

describe('recommendOrgPars', () => {
  it('scales pars with daily activity and rounds to packs', () => {
    const low = recommendOrgPars({ facilityTypeId: 'nursing_home_ltc', dailyActivity: 10 });
    const high = recommendOrgPars({ facilityTypeId: 'nursing_home_ltc', dailyActivity: 100 });
    const gloveLow = low.find((l) => l.itemKey === 'gloves')!;
    const gloveHigh = high.find((l) => l.itemKey === 'gloves')!;
    expect(gloveHigh.facilityPar).toBeGreaterThan(gloveLow.facilityPar);
    // gloves: 100 residents × 6/day × 14 days × 1.1 = 9240 → pack 100 → 9300.
    expect(gloveHigh.facilityPar % 100).toBe(0);
  });

  it('falls back to the generic library for an unknown facility type', () => {
    const pars = recommendOrgPars({ facilityTypeId: 'nope', dailyActivity: 50 });
    expect(pars.length).toBe(PAR_CONFIGS.other!.coefficients.length);
  });
});

describe('par configs cover every facility type', () => {
  it('has a config for each facility type id', () => {
    for (const t of FACILITY_TYPES) {
      expect(parConfigFor(t.id), `missing par config for ${t.id}`).toBeDefined();
    }
  });

  it('gives every config a usable prompt, unit, and coefficients', () => {
    for (const config of Object.values(PAR_CONFIGS)) {
      expect(config.activityPrompt.trim().length).toBeGreaterThan(0);
      expect(config.activityUnit.trim().length).toBeGreaterThan(0);
      expect(config.daysOfSupply).toBeGreaterThan(0);
      expect(config.buffer).toBeGreaterThanOrEqual(0);
      expect(config.coefficients.length).toBeGreaterThanOrEqual(3);
      for (const c of config.coefficients) {
        expect(c.unitsPerActivityPerDay).toBeGreaterThan(0);
        expect(c.packSize).toBeGreaterThan(0);
      }
    }
  });

  it('stocks floss for a dental practice', () => {
    const keys = parConfigFor('dental_practice')?.coefficients.map((c) => c.itemKey) ?? [];
    expect(keys).toContain('floss');
  });

  // Bug fix: `activityUnit` is a DISPLAY PHRASE ("patients per day") that
  // already carries the period, so feeding it as the volume step's default
  // noun produced "patients per day" + a separate "per day" dropdown —
  // "patients per day per day". `activityNoun` is the bare noun the noun
  // field actually wants; it must never itself carry a period.
  it('gives every config a bare activityNoun with no period baked in', () => {
    for (const config of Object.values(PAR_CONFIGS)) {
      expect(
        config.activityNoun.trim().length,
        `${config.facilityTypeId} activityNoun`,
      ).toBeGreaterThan(0);
      expect(config.activityNoun).not.toContain(' per ');
    }
  });
});
