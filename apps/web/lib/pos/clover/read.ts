import 'server-only';
import { z } from 'zod';
import { parseProviderJson, readProviderJson, ProviderJsonError } from '../provider-json';
import {
  cloverBindingSchema,
  cloverId,
  cloverItemSchema,
  cloverLineSchema,
  cloverOrderSchema,
  cloverOrigins,
  cloverRefundSchema,
  cloverStockSchema,
  CloverReadError,
  type CloverBinding,
} from './contracts';

export function parseCloverJson(text: string): unknown {
  try {
    return parseProviderJson(text);
  } catch (error) {
    throw new CloverReadError(error instanceof ProviderJsonError ? error.code : 'invalid_response');
  }
}
export async function readCloverJson(response: Response): Promise<unknown> {
  try {
    return await readProviderJson(response);
  } catch (error) {
    throw new CloverReadError(error instanceof ProviderJsonError ? error.code : 'unavailable');
  }
}
function parseResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CloverReadError('invalid_response');
  return result.data;
}
export interface CloverReadAccess {
  organizationId: string;
  connectionId: string;
  merchantId: string;
  environment: CloverBinding['environment'];
  status: 'active' | 'disconnected' | 'refresh_uncertain';
  accessToken: string;
  grants: CloverBinding['grants'];
}
export interface CloverReadDependencies {
  /** P14 rechecks persisted connection authorization/revocation on EVERY request. */
  access: () => Promise<CloverReadAccess>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRequests?: number;
  maxDurationMs?: number;
}

export function createCloverReader(input: CloverBinding, deps: CloverReadDependencies) {
  const binding = cloverBindingSchema.parse(input);
  const transport = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let requests = 0;
  const started = Date.now();
  const duration = Math.min(120000, deps.maxDurationMs ?? 120000);
  async function get(
    path: string,
    grant: keyof CloverBinding['grants'],
    query = new URLSearchParams(),
  ): Promise<unknown> {
    if (!binding.grants[grant]) throw new CloverReadError('forbidden');
    const url = new URL(
      `/v3/merchants/${binding.merchantId}/${path}`,
      cloverOrigins[binding.environment],
    );
    url.search = query.toString();
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = duration - (Date.now() - started);
      if (++requests > Math.min(100, deps.maxRequests ?? 100) || remaining <= 0)
        throw new CloverReadError('limit');
      const a = await deps.access();
      if (
        a.organizationId !== binding.organizationId ||
        a.connectionId !== binding.connectionId ||
        a.merchantId !== binding.merchantId ||
        a.environment !== binding.environment
      )
        throw new CloverReadError('scope_mismatch');
      if (a.status !== 'active') throw new CloverReadError('disconnected');
      if (!a.grants[grant]) throw new CloverReadError('forbidden');
      if (!a.accessToken) throw new CloverReadError('needs_reauth');
      let response: Response;
      try {
        response = await transport(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${a.accessToken}`,
            'User-Agent': 'ProcureMate/1.0 (POS shadow)',
            Accept: 'application/json',
          },
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(Math.min(15000, remaining)),
        });
      } catch {
        if (attempt === 2) throw new CloverReadError('unavailable');
        await sleep(250 * 2 ** attempt);
        continue;
      }
      if (response.status === 401) {
        await response.body?.cancel();
        throw new CloverReadError('needs_reauth');
      }
      if (response.status === 403) {
        await response.body?.cancel();
        throw new CloverReadError('forbidden');
      }
      if (response.status === 429 || response.status >= 500) {
        const retry = response.headers.get('retry-after');
        const specifiedDelay = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : NaN;
        const delay = Number.isFinite(specifiedDelay)
          ? Math.max(0, Math.min(specifiedDelay, 86400000))
          : 250 * 2 ** attempt;
        await response.body?.cancel();
        if (attempt === 2 || delay > 2000) throw new CloverReadError('retry_later', delay);
        await sleep(delay);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new CloverReadError('unavailable');
      }
      return readCloverJson(response);
    }
    throw new CloverReadError('unavailable');
  }
  async function page<T>(
    path: string,
    grant: keyof CloverBinding['grants'],
    schema: z.ZodType<T>,
    query: URLSearchParams,
    offset: number,
  ) {
    query.set('limit', '100');
    query.set('offset', String(offset));
    return parseResponse(
      z.object({ elements: z.array(schema).max(100) }),
      await get(path, grant, query),
    ).elements;
  }
  return {
    binding,
    async order(id: string) {
      const path = `orders/${cloverId.parse(id)}`;
      const before = parseResponse(cloverOrderSchema, await get(path, 'orders'));
      if (before.id !== id) throw new CloverReadError('scope_mismatch');
      const lines = [];
      const seen = new Set<string>();
      for (let offset = 0; ; offset += 100) {
        const batch = await page(
          `${path}/line_items`,
          'orders',
          cloverLineSchema,
          new URLSearchParams({ expand: 'modifications' }),
          offset,
        );
        for (const line of batch) {
          if (seen.has(line.id)) throw new CloverReadError('source_changed');
          seen.add(line.id);
          lines.push(line);
        }
        if (lines.length > 500) throw new CloverReadError('limit');
        if (batch.length < 100) break;
      }
      const after = parseResponse(cloverOrderSchema, await get(path, 'orders'));
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw new CloverReadError('source_changed');
      return { order: after, lines };
    },
    async orderForPayment(id: string) {
      const payment = parseResponse(
        z.object({ id: cloverId, order: z.object({ id: cloverId }) }),
        await get(`payments/${cloverId.parse(id)}`, 'payments'),
      );
      if (payment.id !== id) throw new CloverReadError('scope_mismatch');
      return payment.order.id;
    },
    async catalogPage(offset: number) {
      z.number().int().min(0).max(1000000).parse(offset);
      const items = await page(
        'items',
        'inventory',
        cloverItemSchema,
        new URLSearchParams(),
        offset,
      );
      if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new CloverReadError('source_changed');
      return { items, nextOffset: items.length === 100 ? offset + 100 : null };
    },
    async count(id: string) {
      const result = parseResponse(
        cloverStockSchema,
        await get(`item_stocks/${cloverId.parse(id)}`, 'inventory'),
      );
      if (result.item.id !== id) throw new CloverReadError('scope_mismatch');
      return result;
    },
    async refund(id: string) {
      const result = parseResponse(
        cloverRefundSchema,
        await get(`refunds/${cloverId.parse(id)}`, 'payments'),
      );
      if (result.id !== id) throw new CloverReadError('scope_mismatch');
      return result;
    },
    async refunds(window: { fromMs: number; throughMs: number; offset: number }) {
      const w = z
        .strictObject({
          fromMs: z.number().int().safe().nonnegative(),
          throughMs: z.number().int().safe().nonnegative(),
          offset: z.number().int().min(0).max(1000000),
        })
        .parse(window);
      // Platform v3 limits refund queries to 90 days. One-day windows avoid
      // silent provider clamping; creation-time polling cannot prove later voids.
      if (w.throughMs < w.fromMs || w.throughMs - w.fromMs > 86400000)
        throw new CloverReadError('limit');
      const query = new URLSearchParams();
      query.append('filter', `createdTime>=${Math.max(0, w.fromMs - 60000)}`);
      query.append('filter', `createdTime<=${w.throughMs}`);
      const refunds = await page(
        'refunds',
        'payments',
        z.object({ id: cloverId }),
        query,
        w.offset,
      );
      if (new Set(refunds.map((refund) => refund.id)).size !== refunds.length)
        throw new CloverReadError('source_changed');
      return {
        refundIds: refunds.map((refund) => refund.id),
        nextOffset: refunds.length === 100 ? w.offset + 100 : null,
      };
    },
    async changedOrders(window: { fromMs: number; throughMs: number; offset: number }) {
      const w = z
        .strictObject({
          fromMs: z.number().int().nonnegative(),
          throughMs: z.number().int().nonnegative(),
          offset: z.number().int().min(0).max(1000000),
        })
        .parse(window);
      // Explicit finite window, with one-minute overlap at its beginning. This is
      // a read plan, never a durable checkpoint or a claim of complete source coverage.
      if (w.throughMs < w.fromMs || w.throughMs - w.fromMs > 86400000)
        throw new CloverReadError('limit');
      const query = new URLSearchParams();
      query.append('filter', `modifiedTime>=${Math.max(0, w.fromMs - 60000)}`);
      query.append('filter', `modifiedTime<=${w.throughMs}`);
      const orders = await page('orders', 'orders', z.object({ id: cloverId }), query, w.offset);
      if (new Set(orders.map((o) => o.id)).size !== orders.length)
        throw new CloverReadError('source_changed');
      return {
        orderIds: orders.map((o) => o.id),
        next: orders.length === 100 ? { ...w, offset: w.offset + 100 } : null,
        window: w,
        coverage: 'unverified' as const,
      };
    },
  };
}
export type CloverReader = ReturnType<typeof createCloverReader>;
