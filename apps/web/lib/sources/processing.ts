import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { recordRestockMetric } from '@/lib/observability/restock';

const instant = z.iso.datetime({ offset: true });
const elapsed = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
const sourceTimingSchema = z
  .strictObject({
    version: z.literal('source-health-timing-v1'),
    sampledAt: instant,
    oldestPendingAt: instant.nullable(),
    oldestReviewAt: instant.nullable(),
    unmeasuredReview: z.number().int().nonnegative(),
    latestCompletedAt: instant.nullable(),
    intakeToReadyMs: elapsed,
    reviewToCompleteMs: elapsed,
  })
  .refine((value) =>
    [value.oldestPendingAt, value.oldestReviewAt, value.latestCompletedAt].every(
      (date) => date === null || Date.parse(date) <= Date.parse(value.sampledAt),
    ),
  );

export const sourceHealthSchema = z.array(
  z.strictObject({
    id: z.uuid(),
    provider: z.enum(['file', 'gmail', 'clover', 'square']),
    purpose: z.enum(['purchasing', 'pos']),
    status: z.enum([
      'pending',
      'active',
      'paused',
      'needs_reauth',
      'revocation_pending',
      'disconnected',
    ]),
    lastSuccessAt: z.string().nullable(),
    sourceEffectiveAt: z.string().nullable(),
    lastErrorCode: z
      .enum([
        'provider_unavailable',
        'invalid_source',
        'needs_reauth',
        'retry_exhausted',
        'revocation_failed',
      ])
      .nullable(),
    pending: z.number().int().nonnegative(),
    review: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    timing: sourceTimingSchema.optional(),
    poll: z
      .strictObject({
        version: z.literal('source-health-poll-v1'),
        sampledAt: instant,
        nextAttemptAt: instant.nullable(),
        leaseUntil: instant.nullable(),
        retryStopped: z.boolean(),
      })
      .nullable()
      .optional(),
  }),
);
export type SourceHealth = z.infer<typeof sourceHealthSchema>;
export const sourceActionSchema = z.strictObject({
  action: z.enum(['pause', 'resume', 'disconnect', 'retry']),
});
export class SourceProcessingError extends Error {
  constructor(readonly code: 'forbidden' | 'conflict' | 'unavailable') {
    super(code);
  }
}
type Client = Pick<SupabaseClient<Database>, 'rpc'>;
function check(error: { code?: string } | null) {
  if (error)
    throw new SourceProcessingError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}
export async function loadSourceHealth(sb: Client): Promise<SourceHealth> {
  const started = performance.now();
  try {
    const { data, error } = await sb.rpc('source_health_v3');
    check(error);
    const parsed = sourceHealthSchema.safeParse(data);
    if (!parsed.success) throw new SourceProcessingError('unavailable');
    for (const source of parsed.data) {
      const timing = source.timing;
      const age = (value: string | null | undefined) =>
        timing && value ? Date.parse(timing.sampledAt) - Date.parse(value) : null;
      recordRestockMetric({
        stage: 'source_health',
        outcome: source.failed || source.lastErrorCode ? 'gap' : 'success',
        durationMs: performance.now() - started,
        rows: 1,
        queued: source.pending,
        pendingReview: source.review,
        failed: source.failed,
        queueAgeMs: age(timing?.oldestPendingAt),
        reviewAgeMs: timing?.unmeasuredReview ? null : age(timing?.oldestReviewAt),
        intakeToReadyMs: timing?.intakeToReadyMs ?? null,
        reviewToCompleteMs: timing?.reviewToCompleteMs ?? null,
        // Original transaction dates and successful reads do not prove delivery/coverage.
        sourceAgeMs: null,
      });
    }
    return parsed.data;
  } catch (error) {
    recordRestockMetric({
      stage: 'source_health',
      outcome:
        error instanceof SourceProcessingError && error.code === 'forbidden'
          ? 'forbidden'
          : 'unavailable',
      durationMs: performance.now() - started,
    });
    throw error;
  }
}
export async function controlSource(sb: Client, id: string, input: unknown) {
  const { action } = sourceActionSchema.parse(input);
  const { error } = await sb.rpc('source_control_v1', {
    p_connection: z.uuid().parse(id),
    p_action: action,
  });
  check(error);
}

const leaseSchema = z.strictObject({
  connectionId: z.uuid(),
  organizationId: z.uuid(),
  provider: z.enum(['file', 'gmail', 'clover', 'square']),
  accountKey: z.string(),
  token: z.uuid(),
  generation: z.number().int().positive(),
  status: z.enum(['active', 'revocation_pending']),
  checkpoint: z.json(),
  checkpointVersion: z.number().int().nonnegative(),
  consent: z.json(),
});
export type SourceLease = z.infer<typeof leaseSchema>;
export async function acquireSourceLease(
  sb: Client,
  connectionId: string,
  provider: SourceLease['provider'],
) {
  const { data, error } = await sb.rpc('source_worker_lease_v1', {
    p_connection: z.uuid().parse(connectionId),
    p_provider: provider,
  });
  check(error);
  if (data === null) return null;
  const parsed = leaseSchema.safeParse(data);
  if (
    !parsed.success ||
    parsed.data.connectionId !== connectionId ||
    parsed.data.provider !== provider
  )
    throw new SourceProcessingError('unavailable');
  return parsed.data;
}
export async function releaseSourceLease(
  sb: Client,
  lease: SourceLease,
  errorCode?: 'provider_unavailable' | 'invalid_source' | 'needs_reauth' | 'revocation_failed',
) {
  const { error } = await sb.rpc('source_worker_release_v1', {
    p_connection: lease.connectionId,
    p_token: lease.token,
    ...(errorCode ? { p_error: errorCode } : {}),
  });
  check(error);
}
export const sourceObjectSchema = z.strictObject({
  objectId: z.string().min(1).max(300),
  revision: z.string().min(1).max(150),
  deliveryId: z.string().min(1).max(300),
  effectiveAt: z.iso.datetime({ offset: true }).nullable(),
  payload: z.record(z.string(), z.json()),
});
export async function acceptSourcePage(
  sb: Client,
  lease: SourceLease,
  next: Record<string, Json>,
  objects: z.infer<typeof sourceObjectSchema>[],
) {
  if (lease.status !== 'active') throw new SourceProcessingError('forbidden');
  const parsed = z.array(sourceObjectSchema).max(100).parse(objects);
  const { data, error } = await sb.rpc('source_accept_page_v1', {
    p_connection: lease.connectionId,
    p_token: lease.token,
    p_version: lease.checkpointVersion,
    p_next: next,
    p_objects: parsed,
  });
  check(error);
  const receipt = z
    .strictObject({
      version: z.literal(1),
      intakeIds: z.array(z.uuid()),
      checkpointVersion: z.number().int().positive(),
    })
    .safeParse(data);
  if (
    !receipt.success ||
    receipt.data.checkpointVersion !== lease.checkpointVersion + 1 ||
    receipt.data.intakeIds.length !== objects.length
  )
    throw new SourceProcessingError('unavailable');
  return receipt.data;
}
