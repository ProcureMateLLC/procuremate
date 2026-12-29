import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readProviderJson, ProviderJsonError } from '../provider-json';
import {
  SQUARE_API_VERSION,
  squareOrigins,
  squareBindingSchema,
  squareId,
  squareOrderSchema,
  squareCatalogSchema,
  squareCountSchema,
  squareRefundSchema,
  squareAdjustmentSchema,
  SquareReadError,
  checkSquareLocation,
  type SquareBinding,
} from './contracts';

export interface SquareReadAccess {
  organizationId: string;
  connectionId: string;
  merchantId: string;
  environment: SquareBinding['environment'];
  locationIds: string[];
  scopes: SquareBinding['scopes'];
  status: 'active' | 'disconnected';
  accessToken: string;
}
export interface SquareReadDependencies {
  /** P14 must reload persisted authorization/revocation for every request. */
  access: () => Promise<SquareReadAccess>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRequests?: number;
  maxDurationMs?: number;
}
export function checkSquareAccess(binding: SquareBinding, access: SquareReadAccess) {
  if (
    access.organizationId !== binding.organizationId ||
    access.connectionId !== binding.connectionId ||
    access.merchantId !== binding.merchantId ||
    access.environment !== binding.environment ||
    binding.locationIds.some((id) => !access.locationIds.includes(id))
  )
    throw new SquareReadError('scope_mismatch');
  if (access.status !== 'active') throw new SquareReadError('disconnected');
  if (!access.accessToken) throw new SquareReadError('needs_reauth');
}
export async function readSquareJson(response: Response) {
  try {
    return await readProviderJson(response);
  } catch (error) {
    throw new SquareReadError(error instanceof ProviderJsonError ? error.code : 'unavailable');
  }
}
function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SquareReadError('invalid_response');
  return result.data;
}
const cursorValue = z.string().min(1).max(4096);
export const squareCursorSchema = z.strictObject({
  value: cursorValue,
  queryKey: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SquareCursor = z.infer<typeof squareCursorSchema>;
const responseCursor = { cursor: cursorValue.nullish() };

export function createSquareReader(input: SquareBinding, deps: SquareReadDependencies) {
  const binding = squareBindingSchema.parse(input);
  const transport = deps.fetch ?? fetch,
    sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let requests = 0;
  const started = (deps.now ?? Date.now)();
  const pageLinks = new Map<string, string>();
  async function request(path: string, scope: SquareBinding['scopes'][number], body?: object) {
    if (!binding.scopes.includes(scope)) throw new SquareReadError('forbidden');
    for (let attempt = 0; attempt < 3; attempt++) {
      if (
        ++requests > (deps.maxRequests ?? 100) ||
        (deps.now ?? Date.now)() - started >= (deps.maxDurationMs ?? 120000)
      )
        throw new SquareReadError('limit');
      const access = await deps.access();
      checkSquareAccess(binding, access);
      if (!access.scopes.includes(scope)) throw new SquareReadError('forbidden');
      let response: Response;
      try {
        response = await transport(new URL(path, squareOrigins[binding.environment]), {
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: `Bearer ${access.accessToken}`,
            'Square-Version': SQUARE_API_VERSION,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        if (attempt === 2) throw new SquareReadError('unavailable');
        await sleep(250 * 2 ** attempt);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new SquareReadError(response.status === 401 ? 'needs_reauth' : 'forbidden');
      }
      if (response.status === 429 || response.status >= 500) {
        const retry = response.headers.get('retry-after');
        const specified = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - (deps.now ?? Date.now)()
          : NaN;
        const delay = Number.isFinite(specified)
          ? Math.max(0, Math.min(specified, 86400000))
          : 250 * 2 ** attempt;
        await response.body?.cancel();
        if (attempt === 2 || delay > 2000) throw new SquareReadError('retry_later', delay);
        await sleep(delay);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new SquareReadError('unavailable');
      }
      const data = await readSquareJson(response);
      const envelope = parsed(z.object({ errors: z.array(z.unknown()).optional() }), data);
      if (envelope.errors?.length) throw new SquareReadError('invalid_response');
      return data;
    }
    throw new SquareReadError('unavailable');
  }
  function pageScope(query: object, cursor?: SquareCursor | null) {
    const queryKey = createHash('sha256')
      .update(
        JSON.stringify([
          binding.organizationId,
          binding.connectionId,
          binding.merchantId,
          binding.environment,
          binding.locationIds,
          SQUARE_API_VERSION,
          query,
        ]),
      )
      .digest('hex');
    if (cursor && parsed(squareCursorSchema, cursor).queryKey !== queryKey)
      throw new SquareReadError('scope_mismatch');
    return {
      queryKey,
      next(value: string | null | undefined): SquareCursor | null {
        if (!value) return null;
        const key = queryKey + ':' + value,
          previous = pageLinks.get(key),
          from = cursor?.value ?? '';
        if (value === cursor?.value || (previous !== undefined && previous !== from))
          throw new SquareReadError('source_changed');
        pageLinks.set(key, from);
        return { value, queryKey };
      },
    };
  }
  return {
    binding,
    async order(id: string) {
      const r = parsed(
        z.object({ order: squareOrderSchema }),
        await request(`/v2/orders/${squareId.parse(id)}`, 'ORDERS_READ'),
      );
      if (r.order.id !== id) throw new SquareReadError('scope_mismatch');
      checkSquareLocation(binding, r.order.location_id);
      return r.order;
    },
    async orderForPayment(id: string) {
      const r = parsed(
        z.object({
          payment: z.object({ id: squareId, location_id: squareId, order_id: squareId }),
        }),
        await request(`/v2/payments/${squareId.parse(id)}`, 'PAYMENTS_READ'),
      );
      if (r.payment.id !== id) throw new SquareReadError('scope_mismatch');
      checkSquareLocation(binding, r.payment.location_id);
      return r.payment.order_id;
    },
    async refund(id: string) {
      const r = parsed(
        z.object({ refund: squareRefundSchema }),
        await request(`/v2/refunds/${squareId.parse(id)}`, 'PAYMENTS_READ'),
      );
      if (r.refund.id !== id) throw new SquareReadError('scope_mismatch');
      checkSquareLocation(binding, r.refund.location_id);
      return r.refund;
    },
    async returnAdjustment(id: string) {
      const r = parsed(
        z.object({ adjustment: squareAdjustmentSchema }),
        await request(`/v2/inventory/adjustments/${squareId.parse(id)}`, 'INVENTORY_READ'),
      );
      if (r.adjustment.id !== id) throw new SquareReadError('scope_mismatch');
      checkSquareLocation(binding, r.adjustment.location_id);
      return r.adjustment;
    },
    async count(variationId: string, locationId: string) {
      squareId.parse(variationId);
      checkSquareLocation(binding, locationId);
      const seen = new Set<string>();
      let cursor: string | undefined;
      const counts = [];
      do {
        const query = new URLSearchParams({
          location_ids: locationId,
          ...(cursor ? { cursor } : {}),
        });
        const r = parsed(
          z.object({ counts: z.array(squareCountSchema).optional(), ...responseCursor }),
          await request(`/v2/inventory/${variationId}?${query}`, 'INVENTORY_READ'),
        );
        for (const count of r.counts ?? []) {
          if (count.catalog_object_id !== variationId || count.location_id !== locationId)
            throw new SquareReadError('scope_mismatch');
          if (count.state === 'IN_STOCK') counts.push(count);
        }
        if (counts.length > 1) throw new SquareReadError('source_changed');
        // All state pages are consumed; no count does not mean zero stock.
        if (r.cursor && seen.has(r.cursor)) throw new SquareReadError('source_changed');
        cursor = r.cursor ?? undefined;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return counts[0] ?? null;
    },
    async catalogPage(cursor?: SquareCursor | null) {
      const scope = pageScope({ kind: 'catalog', types: 'ITEM_VARIATION' }, cursor);
      const query = new URLSearchParams({
        types: 'ITEM_VARIATION',
        ...(cursor ? { cursor: cursor.value } : {}),
      });
      const r = parsed(
        z.object({ objects: z.array(squareCatalogSchema).max(100).optional(), ...responseCursor }),
        await request(`/v2/catalog/list?${query}`, 'ITEMS_READ'),
      );
      const objects = r.objects ?? [];
      if (new Set(objects.map((o) => o.id)).size !== objects.length)
        throw new SquareReadError('source_changed');
      return { objects, next: scope.next(r.cursor) };
    },
    async catalogVariation(id: string, version: string) {
      z.string()
        .regex(/^(?:0|[1-9]\d{0,18})$/)
        .parse(version);
      const r = parsed(
        z.object({ object: squareCatalogSchema }),
        await request(
          `/v2/catalog/object/${squareId.parse(id)}?catalog_version=${version}`,
          'ITEMS_READ',
        ),
      );
      if (r.object.id !== id || r.object.version !== version)
        throw new SquareReadError('source_changed');
      return r.object;
    },
    async locations() {
      const r = parsed(
        z.object({
          locations: z
            .array(
              z.object({
                id: squareId,
                merchant_id: squareId,
                status: z.string(),
                timezone: z.string().optional(),
              }),
            )
            .optional(),
        }),
        await request('/v2/locations', 'MERCHANT_PROFILE_READ'),
      );
      const all = r.locations ?? [];
      if (all.some((l) => l.merchant_id !== binding.merchantId))
        throw new SquareReadError('scope_mismatch');
      if (binding.locationIds.some((id) => !all.some((l) => l.id === id && l.status === 'ACTIVE')))
        throw new SquareReadError('scope_mismatch');
      return all.filter((l) => binding.locationIds.includes(l.id));
    },
    async changedOrders(window: { from: string; through: string }, cursor?: SquareCursor | null) {
      const w = parsed(
        z.strictObject({
          from: z.iso.datetime({ offset: true }),
          through: z.iso.datetime({ offset: true }),
        }),
        window,
      );
      const from = Date.parse(w.from),
        through = Date.parse(w.through);
      if (through < from || through - from > 86400000) throw new SquareReadError('limit');
      const query = {
        filter: {
          date_time_filter: {
            updated_at: {
              start_at: new Date(Math.max(0, from - 60000)).toISOString(),
              end_at: w.through,
            },
          },
        },
        sort: { sort_field: 'UPDATED_AT', sort_order: 'ASC' },
      };
      const body = { location_ids: binding.locationIds, query, limit: 100, return_entries: true };
      const scope = pageScope({ kind: 'orders', ...body }, cursor);
      const r = parsed(
        z.object({
          order_entries: z
            .array(z.object({ order_id: squareId, location_id: squareId }))
            .max(100)
            .optional(),
          ...responseCursor,
        }),
        await request('/v2/orders/search', 'ORDERS_READ', {
          ...body,
          ...(cursor ? { cursor: cursor.value } : {}),
        }),
      );
      const entries = r.order_entries ?? [];
      for (const entry of entries) checkSquareLocation(binding, entry.location_id);
      if (new Set(entries.map((e) => e.order_id)).size !== entries.length)
        throw new SquareReadError('source_changed');
      return {
        orderIds: entries.map((e) => e.order_id),
        next: scope.next(r.cursor),
        window: w,
        coverage: 'unverified' as const,
      };
    },
    async refunds(
      window: { from: string; through: string },
      locationId: string,
      cursor?: SquareCursor | null,
    ) {
      checkSquareLocation(binding, locationId);
      const w = parsed(
        z.strictObject({
          from: z.iso.datetime({ offset: true }),
          through: z.iso.datetime({ offset: true }),
        }),
        window,
      );
      if (
        Date.parse(w.through) < Date.parse(w.from) ||
        Date.parse(w.through) - Date.parse(w.from) > 86400000
      )
        throw new SquareReadError('limit');
      const query = {
        begin_time: new Date(Math.max(0, Date.parse(w.from) - 60000)).toISOString(),
        end_time: w.through,
        location_id: locationId,
        sort_order: 'ASC',
        limit: '100',
      };
      const scope = pageScope({ kind: 'refunds', ...query }, cursor);
      const r = parsed(
        z.object({ refunds: z.array(squareRefundSchema).max(100).optional(), ...responseCursor }),
        await request(
          `/v2/refunds?${new URLSearchParams({ ...query, ...(cursor ? { cursor: cursor.value } : {}) })}`,
          'PAYMENTS_READ',
        ),
      );
      const refunds = r.refunds ?? [];
      if (
        refunds.some((r) => r.location_id !== locationId) ||
        new Set(refunds.map((r) => r.id)).size !== refunds.length
      )
        throw new SquareReadError('scope_mismatch');
      return { ids: refunds.map((r) => r.id), next: scope.next(r.cursor) };
    },
    async returns(window: { from: string; through: string }, cursor?: SquareCursor | null) {
      const w = parsed(
        z.strictObject({
          from: z.iso.datetime({ offset: true }),
          through: z.iso.datetime({ offset: true }),
        }),
        window,
      );
      if (
        Date.parse(w.through) < Date.parse(w.from) ||
        Date.parse(w.through) - Date.parse(w.from) > 86400000
      )
        throw new SquareReadError('limit');
      const body = {
        location_ids: binding.locationIds,
        types: ['ADJUSTMENT'],
        updated_after: new Date(Math.max(0, Date.parse(w.from) - 60000)).toISOString(),
        updated_before: w.through,
        limit: 100,
      };
      const scope = pageScope({ kind: 'returns', ...body }, cursor);
      const r = parsed(
        z.object({
          changes: z
            .array(z.object({ type: z.string(), adjustment: squareAdjustmentSchema.optional() }))
            .max(100)
            .optional(),
          ...responseCursor,
        }),
        await request('/v2/inventory/changes/batch-retrieve', 'INVENTORY_READ', {
          ...body,
          ...(cursor ? { cursor: cursor.value } : {}),
        }),
      );
      const ids: string[] = [];
      for (const change of r.changes ?? []) {
        if (change.type !== 'ADJUSTMENT' || !change.adjustment)
          throw new SquareReadError('invalid_response');
        const a = change.adjustment;
        checkSquareLocation(binding, a.location_id);
        if (
          a.from_state === 'SOLD' &&
          a.to_state === 'IN_STOCK' &&
          a.catalog_object_type === 'ITEM_VARIATION'
        )
          ids.push(a.id);
      }
      if (new Set(ids).size !== ids.length) throw new SquareReadError('source_changed');
      return { ids, next: scope.next(r.cursor) };
    },
  };
}
export type SquareReader = ReturnType<typeof createSquareReader>;
