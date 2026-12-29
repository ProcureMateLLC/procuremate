import { z } from 'zod';
import { spendRequestSchema, spendWindow, type SpendRequest } from './spend-metrics';

const optionalText = z
  .string()
  .max(300)
  .optional()
  .transform((value) => (value === '' ? undefined : value));
const searchSchema = z.strictObject({
  period: z.enum(['30', 'custom']).default('30'),
  start: optionalText,
  end: optionalText,
  timezone: optionalText,
  product: optionalText,
  supplier: optionalText,
  buyer: optionalText,
  category: optionalText,
  room: optionalText,
  building: optionalText,
  currency: optionalText,
  basis: z.enum(['gross', 'merchandise_net']).default('gross'),
});
export type SpendSearch = Record<string, string | string[] | undefined>;
export function nextSpendDay(day: string, days = 1): string {
  z.iso.date().parse(day);
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export function spendScopeFromSearch(input: SpendSearch = {}, now = new Date()): SpendRequest {
  const params = searchSchema.parse(input);
  const timezone = params.timezone ?? 'UTC';
  const window = spendWindow(now, timezone);
  const buyer = params.buyer ?? 'all';
  return spendRequestSchema.parse({
    start: params.period === 'custom' ? params.start : window.start,
    end: params.period === 'custom' ? nextSpendDay(params.end ?? '') : window.end,
    timezone,
    amountBasis: params.basis,
    dateBasis: 'purchase_business_date',
    filters: {
      productIds: params.product ? [params.product] : null,
      supplier: params.supplier ?? null,
      buyerScope: buyer === 'all' || buyer === 'team' ? buyer : 'buyer',
      buyerId: buyer === 'all' || buyer === 'team' ? null : buyer,
      category: params.category ?? null,
      roomIds: params.room ? [params.room] : null,
      buildingIds: params.building ? [params.building] : null,
      currency: params.currency ?? null,
    },
  });
}
export function spendScopeHref(scope: SpendRequest, productId?: string): string {
  const query = new URLSearchParams({
    period: 'custom',
    start: scope.start,
    end: nextSpendDay(scope.end, -1),
    timezone: scope.timezone,
    basis: scope.amountBasis,
  });
  const fields = {
    product: productId ?? scope.filters.productIds?.[0],
    supplier: scope.filters.supplier,
    buyer: scope.filters.buyerId ?? scope.filters.buyerScope,
    category: scope.filters.category,
    room: scope.filters.roomIds?.[0],
    building: scope.filters.buildingIds?.[0],
    currency: scope.filters.currency,
  };
  for (const [key, value] of Object.entries(fields)) if (value) query.set(key, value);
  return '/reports/spend?' + query.toString();
}
