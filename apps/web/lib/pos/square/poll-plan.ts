import { createHash } from 'node:crypto';
import { z } from 'zod';
import { squareId, SquareReadError } from './contracts';
import { squareCursorSchema, type SquareCursor } from './read';

const instant = z.number().int().safe().nonnegative();
const page = z.object({
  cursor: squareCursorSchema.nullable(),
  pages: z.number().int().min(0).max(1000),
  seen: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(64),
});
const window = page.extend({
  fromMs: instant,
  throughMs: instant.nullable(),
  locationIndex: z.number().int().min(0).max(9),
});
const base = z.object({
  version: z.literal('square-source-v1'),
  clientId: squareId,
  authorizedAt: z.iso.datetime({ offset: true }),
  coverage: z.literal('unverified'),
});
const full = base.extend({
  stream: z.enum(['orders', 'refunds', 'returns', 'catalog']),
  orders: window,
  refunds: window,
  returns: window,
  catalog: page.extend({
    scanAt: instant.nullable(),
    locationIndex: z.number().int().min(0).max(9),
  }),
  hasMore: z.boolean(),
});
const initial = base.extend({ fromMs: instant });
type Checkpoint = z.infer<typeof full>;
const emptyPage = () => ({ cursor: null, pages: 0, seen: [] });
export function planSquarePoll(input: unknown, locations: readonly string[], now: number) {
  instant.parse(now);
  const parsed = z.union([full, initial]).parse(input);
  const checkpoint: Checkpoint =
    'stream' in parsed
      ? parsed
      : {
          ...parsed,
          stream: 'orders',
          orders: { ...emptyPage(), fromMs: parsed.fromMs, throughMs: null, locationIndex: 0 },
          refunds: { ...emptyPage(), fromMs: parsed.fromMs, throughMs: null, locationIndex: 0 },
          returns: { ...emptyPage(), fromMs: parsed.fromMs, throughMs: null, locationIndex: 0 },
          catalog: { ...emptyPage(), scanAt: null, locationIndex: 0 },
          hasMore: true,
        };
  for (const c of [checkpoint.orders, checkpoint.refunds, checkpoint.returns]) {
    if (
      c.fromMs > now ||
      c.locationIndex >= locations.length ||
      (c.throughMs !== null &&
        (c.throughMs < c.fromMs || c.throughMs > now || c.throughMs - c.fromMs > 86400000))
    )
      throw new SquareReadError('invalid_response');
  }
  const catalog = { ...checkpoint.catalog, scanAt: checkpoint.catalog.scanAt ?? now };
  if (catalog.scanAt > now || catalog.locationIndex >= locations.length)
    throw new SquareReadError('invalid_response');
  const stream = checkpoint.stream,
    c = checkpoint[stream === 'catalog' ? 'orders' : stream];
  const throughMs = c.throughMs ?? Math.min(now, c.fromMs + 86400000);
  return {
    checkpoint,
    stream,
    now,
    locations: [...locations],
    catalog,
    window: { ...c, throughMs },
    requestWindow: {
      from: new Date(c.fromMs).toISOString(),
      through: new Date(throughMs).toISOString(),
    },
  };
}
export function advanceSquarePoll(
  plan: ReturnType<typeof planSquarePoll>,
  cursor: SquareCursor | null,
): Checkpoint {
  const next = structuredClone(plan.checkpoint),
    stream = plan.stream;
  const old = stream === 'catalog' ? plan.catalog : plan.window;
  const hash = cursor ? createHash('sha256').update(cursor.value).digest('hex') : null;
  if (
    cursor &&
    (old.cursor?.value === cursor.value || old.seen.includes(hash!) || old.pages >= 999)
  )
    throw new SquareReadError('source_changed');
  const paging = cursor
    ? { cursor, pages: old.pages + 1, seen: [...old.seen, hash!].slice(-64) }
    : emptyPage();
  if (stream === 'catalog') {
    // One location's count hints per bounded page; preserve the original page cursor until all selected locations are covered.
    next.catalog =
      old.locationIndex + 1 < plan.locations.length
        ? { ...plan.catalog, locationIndex: old.locationIndex + 1 }
        : { ...paging, scanAt: cursor ? plan.catalog.scanAt : null, locationIndex: 0 };
    next.stream = 'orders';
  } else {
    next[stream] = cursor
      ? { ...plan.window, ...paging }
      : stream === 'refunds' && old.locationIndex + 1 < plan.locations.length
        ? { ...plan.window, ...emptyPage(), locationIndex: old.locationIndex + 1 }
        : { ...emptyPage(), fromMs: plan.window.throughMs, throughMs: null, locationIndex: 0 };
    next.stream = stream === 'orders' ? 'refunds' : stream === 'refunds' ? 'returns' : 'catalog';
  }
  next.hasMore =
    next.stream !== 'orders' ||
    next.catalog.cursor !== null ||
    next.catalog.locationIndex > 0 ||
    [next.orders, next.refunds, next.returns].some(
      (c) => c.cursor !== null || c.locationIndex > 0 || c.fromMs < plan.now - 60000,
    );
  return full.parse(next);
}
