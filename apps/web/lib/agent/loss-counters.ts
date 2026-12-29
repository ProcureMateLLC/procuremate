import { z } from 'zod';

/**
 * Per-cause counts the Helper reports on its heartbeat: `silent_losses` for
 * reaches it dropped without making a review card, and `questions_by_cause`
 * for why it asked a person instead of reading the product. Each cause carries
 * the count since the last accepted heartbeat and the running total.
 *
 * The heartbeat schema accepts both fields as `unknown` and the route reads
 * them here with `safeParse`. A malformed counter costs one log warning and
 * never fails the heartbeat, because a failed heartbeat would show the
 * cameras as offline. The strict result schema is not involved.
 */
export const lossCountersSchema = z
  .record(
    z.string().regex(/^[a-z0-9_]{1,40}$/),
    z
      .object({
        since_report: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      })
      // A newer Helper may add per-cause fields; they are tolerated, not logged.
      .loose(),
  )
  .refine((counters) => Object.keys(counters).length <= 32);

export interface LossCount {
  since_report: number;
  total: number;
}

export type LossCountersReading =
  | { kind: 'absent' }
  | { kind: 'malformed' }
  | { kind: 'counted'; newSinceReport: Record<string, LossCount> };

/** Reads one counter field; only causes with losses since the last report are kept. */
export function readLossCounters(value: unknown): LossCountersReading {
  if (value === undefined) return { kind: 'absent' };
  const parsed = lossCountersSchema.safeParse(value);
  if (!parsed.success) return { kind: 'malformed' };
  const newSinceReport: Record<string, LossCount> = {};
  for (const [cause, count] of Object.entries(parsed.data)) {
    if (count.since_report > 0) {
      newSinceReport[cause] = { since_report: count.since_report, total: count.total };
    }
  }
  return { kind: 'counted', newSinceReport };
}

/**
 * Results the Helper is holding because the cloud refused them, by the code it
 * refused with (`plan_required`, `monitoring_config_changed`, `http_422`...).
 * A count of what is parked now, not a delta, so it repeats until they deliver
 * or expire. Read with `safeParse` like the counters above.
 */
export const parkedResultsSchema = z
  .record(z.string().regex(/^[a-z0-9_]{1,40}$/), z.number().int().nonnegative())
  .refine((parked) => Object.keys(parked).length <= 32);

export type ParkedResultsReading =
  { kind: 'absent' } | { kind: 'malformed' } | { kind: 'counted'; parked: Record<string, number> };

/** Reads the parked-results field; only codes something is parked under are kept. */
export function readParkedResults(value: unknown): ParkedResultsReading {
  if (value === undefined) return { kind: 'absent' };
  const result = parkedResultsSchema.safeParse(value);
  if (!result.success) return { kind: 'malformed' };
  return {
    kind: 'counted',
    parked: Object.fromEntries(Object.entries(result.data).filter(([, count]) => count > 0)),
  };
}
