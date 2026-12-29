import { z } from 'zod';
import { cloverId, CloverReadError } from './contracts';

const instant = z.number().int().safe().nonnegative();
const offset = z.number().int().min(0).max(1000000).multipleOf(100);
const cursor = z.strictObject({ fromMs: instant, throughMs: instant.nullable(), offset });
const legacySchema = cursor.extend({
  version: z.literal('clover-source-v1'),
  clientId: cloverId,
  coverage: z.literal('unverified'),
});
const checkpointSchema = z.strictObject({
  version: z.literal('clover-source-v2'),
  clientId: cloverId,
  coverage: z.literal('unverified'),
  stream: z.enum(['orders', 'refunds', 'catalog']),
  orders: cursor,
  refunds: cursor,
  catalog: z.strictObject({ offset, scanAt: instant.nullable() }),
  hasMore: z.boolean(),
});
type Checkpoint = z.infer<typeof checkpointSchema>;

/** Read-plan migration only. Coverage remains unverified: offsets cannot prove
 * source completeness, and older refund revisions lack a change-time cursor. */
export function planCloverPoll(input: unknown, historyDays: 0 | 30 | 90, now: number) {
  instant.parse(now);
  const parsed = z.union([legacySchema, checkpointSchema]).parse(input);
  const checkpoint: Checkpoint =
    parsed.version === 'clover-source-v2'
      ? parsed
      : {
          version: 'clover-source-v2',
          clientId: parsed.clientId,
          coverage: 'unverified',
          stream: 'orders',
          orders: { fromMs: parsed.fromMs, throughMs: parsed.throughMs, offset: parsed.offset },
          refunds: {
            fromMs: Math.max(0, Math.min(parsed.fromMs, now - historyDays * 86400000)),
            throughMs: null,
            offset: 0,
          },
          catalog: { offset: 0, scanAt: null },
          hasMore: true,
        };
  for (const c of [checkpoint.orders, checkpoint.refunds]) {
    if (
      c.fromMs > now ||
      (c.throughMs !== null &&
        (c.throughMs < c.fromMs || c.throughMs > now || c.throughMs - c.fromMs > 86400000))
    )
      throw new CloverReadError('invalid_response');
  }
  if (checkpoint.catalog.scanAt !== null && checkpoint.catalog.scanAt > now)
    throw new CloverReadError('invalid_response');
  const c = checkpoint.stream === 'refunds' ? checkpoint.refunds : checkpoint.orders;
  return {
    checkpoint,
    now,
    stream: checkpoint.stream,
    window: { ...c, throughMs: c.throughMs ?? Math.min(now, c.fromMs + 86400000) },
    catalog: { offset: checkpoint.catalog.offset, scanAt: checkpoint.catalog.scanAt ?? now },
  };
}
export function advanceCloverPoll(
  plan: ReturnType<typeof planCloverPoll>,
  nextOffset: number | null,
): Checkpoint {
  const oldOffset = plan.stream === 'catalog' ? plan.catalog.offset : plan.window.offset;
  if (
    nextOffset !== null &&
    (nextOffset !== oldOffset + 100 || !offset.safeParse(nextOffset).success)
  )
    throw new CloverReadError('limit');
  const next: Checkpoint = structuredClone(plan.checkpoint);
  if (plan.stream === 'catalog') {
    next.catalog = {
      offset: nextOffset ?? 0,
      scanAt: nextOffset === null ? null : plan.catalog.scanAt,
    };
    next.stream = 'orders';
  } else {
    next[plan.stream] =
      nextOffset === null
        ? { fromMs: plan.window.throughMs, throughMs: null, offset: 0 }
        : { ...plan.window, offset: nextOffset };
    next.stream = plan.stream === 'orders' ? 'refunds' : 'catalog';
  }
  next.hasMore =
    next.stream !== 'orders' ||
    next.catalog.offset > 0 ||
    [next.orders, next.refunds].some((c) => c.offset > 0 || c.fromMs < plan.now - 60000);
  return checkpointSchema.parse(next);
}
