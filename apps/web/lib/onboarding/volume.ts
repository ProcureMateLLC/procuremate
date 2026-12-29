/**
 * Onboarding volume normalization.
 *
 * The operator answers in whatever unit they actually track — 90 residents
 * standing, 250 patients a day, 1,200 meals a month. The par engine's
 * coefficients are all `unitsPerActivityPerDay`, so everything reduces to one
 * daily activity rate. `organizations.daily_volume` is `numeric`, so fractional
 * rates survive; the operator's own phrasing is kept for display.
 */

export const VOLUME_PERIODS = ['standing', 'day', 'week', 'month', 'year'] as const;

export type VolumePeriod = (typeof VOLUME_PERIODS)[number];

export interface VolumeInput {
  value: number;
  noun: string;
  period: VolumePeriod;
}

export interface NormalizedVolume {
  /** Activity units per day — what the coefficient math multiplies. */
  dailyVolume: number;
  /** The operator's phrasing, for display ("patients per month"). */
  operationUnit: string;
}

/** Days each period spans. A standing count is already a daily level. */
const DIVISOR: Record<VolumePeriod, number> = {
  standing: 1,
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

export function periodLabel(period: VolumePeriod): string {
  return period === 'standing' ? 'standing count' : `per ${period}`;
}

export function normalizeVolume({ value, noun, period }: VolumeInput): NormalizedVolume {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('Volume must be greater than zero');
  }
  const cleanNoun = noun.trim().toLowerCase();
  if (!cleanNoun) throw new Error('Volume needs a noun (residents, patients, meals…)');

  return {
    dailyVolume: value / DIVISOR[period],
    operationUnit: period === 'standing' ? cleanNoun : `${cleanNoun} ${periodLabel(period)}`,
  };
}
