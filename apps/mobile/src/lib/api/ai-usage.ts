import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * AI credit position for the signed-in organization.
 *
 * Metered in micros of spend, not in calls: the included allowance is a dollar
 * entitlement, and a call count stopped being the thing that limits AI when
 * metering moved to spend.
 */
export const aiUsageSchema = z
  .object({
    included_micros: z.number().int().nonnegative(),
    included_used_micros: z.number().int().nonnegative(),
    available_micros: z.number().int().nonnegative(),
    pct_used: z.number().min(0).max(100),
    blocked: z.boolean(),
    period_start: z.string().datetime(),
  })
  .strict();

export type AiUsage = z.infer<typeof aiUsageSchema>;

export function loadAiUsage({
  client = defaultClient,
  signal,
}: MobileReadOptions = {}): Promise<AiUsage> {
  return client.get('/api/ai-usage', aiUsageSchema, { signal });
}

const defaultClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

/** Percent of the monthly allowance consumed, server-derived. */
export function aiUsagePercent(usage: AiUsage): number {
  return Math.min(100, Math.max(0, Math.round(usage.pct_used)));
}

export function aiUsageResetAt(periodStart: string): Date {
  const start = new Date(periodStart);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
}
