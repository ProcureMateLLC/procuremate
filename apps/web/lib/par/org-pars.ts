/**
 * Onboarding par glue (Location System v2 §4.2 / Stage 9). Ties the operator's
 * onboarding inputs (facility type + daily activity volume) to the coefficient
 * library and the universal par engine, producing a recommended facility par per
 * item. Pure — the onboarding flow and any seed job feed it the numbers.
 */
import { computeFacilityPars, type FacilityParLine } from './par-engine';
import { parConfigFor } from './coefficients';

export interface OrgParRequest {
  facilityTypeId: string;
  /** Typical daily activity volume (residents, patients/day…). */
  dailyActivity: number;
  /** Optional overrides; default to the facility type's config. */
  daysOfSupply?: number;
  buffer?: number;
}

/**
 * Recommended facility pars for the facility type's coefficient library at the
 * given daily activity. Items that don't consume at this volume drop to 0 (the
 * caller can skip them). Unknown facility types fall back to the generic library.
 */
export function recommendOrgPars(req: OrgParRequest): FacilityParLine[] {
  const config = parConfigFor(req.facilityTypeId) ?? parConfigFor('other')!;
  return computeFacilityPars(config.coefficients, {
    dailyActivity: Math.max(0, req.dailyActivity),
    daysOfSupply: req.daysOfSupply ?? config.daysOfSupply,
    buffer: req.buffer ?? config.buffer,
  });
}
