import 'server-only';
import { z } from 'zod';
import { logger } from '@/lib/logger';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const duration = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const metric = z.object({
  stage: z.enum([
    'spend_read',
    'spend_export',
    'purchase_post',
    'gmail_request',
    'gmail_capture',
    'gmail_extract',
    'source_health',
  ]),
  outcome: z.enum([
    'success',
    'gap',
    'invalid',
    'forbidden',
    'unavailable',
    'limit',
    'retry',
    'missing',
    'needs_reauth',
    'changed',
  ]),
  durationMs: duration,
  rows: count.optional(),
  bytes: count.optional(),
  requests: count.optional(),
  unknownAmounts: count.optional(),
  unlocated: count.optional(),
  pendingReview: count.optional(),
  sourceAgeMs: duration.nullable().optional(),
  queued: count.optional(),
  failed: count.optional(),
  queueAgeMs: duration.nullable().optional(),
  reviewAgeMs: duration.nullable().optional(),
  intakeToReadyMs: duration.nullable().optional(),
  reviewToCompleteMs: duration.nullable().optional(),
});
type RestockMetric = z.infer<typeof metric>;

/** Closed, numbers-only metadata into existing logs. Never pass source/error objects.
 * Unknown source freshness remains null; successful reads cannot manufacture coverage. */
export function recordRestockMetric(input: RestockMetric): void {
  try {
    const result = metric.safeParse(input);
    if (!result.success) return;
    if (result.data.outcome === 'success') logger.info('restock_health_v1', result.data);
    else logger.warn('restock_health_v1', result.data);
  } catch {
    // Telemetry must not turn a committed financial effect into an apparent failure.
  }
}
