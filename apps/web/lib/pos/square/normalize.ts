import { assertMoney } from '@procuremate/shared-types';
import { currencyExponent } from '@/lib/invoices/invoice-document';
import { posSnapshotSchema, type PosLine } from '../contracts';
import {
  checkSquareLocation,
  SquareReadError,
  type SquareBinding,
  type SquareEligibility,
  type SquareMapping,
  type SquareLine,
  type SquareOrder,
  type SquareCount,
  type SquareRefund,
  type SquareAdjustment,
} from './contracts';

function canonical(value: string | null | undefined) {
  if (value == null) return null;
  const v = value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  return /^-?0$/.test(v) ? '0' : v;
}
function money(value: { amount?: string | null; currency?: string | null } | null | undefined) {
  if (value?.amount == null || !value.currency) return null;
  try {
    const exponent = currencyExponent(value.currency);
    if (exponent === null) return null;
    const result = { amountMinor: value.amount, currency: value.currency, exponent };
    assertMoney(result);
    return result;
  } catch {
    return null;
  }
}
function mappingFor(
  binding: SquareBinding,
  locationId: string,
  variationId: string | null,
  catalogVersion: string | null,
  mappings: readonly SquareMapping[],
) {
  const matches = mappings.filter(
    (m) =>
      m.merchantId === binding.merchantId &&
      m.locationId === locationId &&
      m.variationId === variationId &&
      m.catalogVersion === catalogVersion,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
/** C08 variant identity must survive into SQL, which resolves mappings itself.
 * A variation ID alone loses seller location and historical catalog version. */
export function squareVariantKey(
  locationId: string,
  variationId: string | null,
  catalogVersion: string | null,
) {
  return variationId === null ? null : JSON.stringify([locationId, variationId, catalogVersion]);
}
export function squareLineUnit(line: SquareLine): string | null {
  const q = canonical(line.quantity);
  if (line.quantity_unit == null) return q != null && !q.includes('.') ? 'item' : null;
  const u = line.quantity_unit.measurement_unit;
  if (!u || line.quantity_unit.precision == null) return null;
  if ((q?.split('.')[1]?.length ?? 0) > Number(line.quantity_unit.precision)) return null;
  const fields = Object.entries(u).filter(([, v]) => v != null);
  if (fields.length !== 1) return null;
  const [key, value] = fields[0]!;
  if (value == null) return null;
  const label =
    typeof value === 'object' ? `custom:${value.name} (${value.abbreviation})` : `${key}:${value}`;
  // Preserve source vocabulary. P03 must explicitly verify any conversion.
  return label.length <= 200 ? label : null;
}
function lineFor(
  binding: SquareBinding,
  locationId: string,
  line: SquareLine,
  mappings: readonly SquareMapping[],
): PosLine {
  if (!line.uid) throw new SquareReadError('unsupported');
  const variationId = line.catalog_object_id ?? null;
  const mapped = mappingFor(
    binding,
    locationId,
    variationId,
    line.catalog_version ?? null,
    mappings,
  );
  const stockItem = line.item_type == null || line.item_type === 'ITEM';
  const variantKey = squareVariantKey(locationId, variationId, line.catalog_version ?? null);
  const name = [line.name, line.variation_name].filter(Boolean).join(' — ').slice(0, 200);
  return {
    id: line.uid,
    catalogItemId: variationId,
    variantKey,
    label: name.length ? name : (variationId ?? 'Unidentified Square line'),
    quantity: stockItem ? canonical(line.quantity) : null,
    unit: squareLineUnit(line),
    unsupported: line.modifiers?.length ? 'modifier' : null,
    mapping: mapped?.mapping && variantKey ? { ...mapped.mapping, variantKey } : null,
    authority: mapped?.authority ?? null,
  };
}
export function normalizeSquareOrder(
  binding: SquareBinding,
  order: SquareOrder,
  mappings: readonly SquareMapping[],
  eligibility: SquareEligibility,
) {
  checkSquareLocation(binding, order.location_id);
  // COMPLETED and CANCELED are terminal. Never treat an open, partially paid or
  // canceled order as an observed sale, nor a financial void as physical return.
  if (order.state !== 'COMPLETED') throw new SquareReadError('not_completed');
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: order.id,
    kind: 'sale',
    state: 'active',
    revision: {
      id: order.version ?? order.updated_at ?? 'unknown',
      sequence: order.version ?? null,
    },
    occurredAt: order.closed_at ?? null,
    businessDate: null,
    transformVersion: 'square-2026-09-16-closed-identity-v2',
    amount: money(order.total_money),
    eligibility,
    lines: (order.line_items ?? []).map((l) => lineFor(binding, order.location_id, l, mappings)),
  });
}
/** calculated_at is receipt of the last input, not its business occurrence date.
 * Keep nanoseconds: truncating to JS milliseconds can hide conflicting counts. */
export function squareCountSequence(value: string | null | undefined): string | null {
  const match = value?.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/,
  );
  if (!match) return null;
  const ms = Date.parse(match[1]! + match[3]!);
  return Number.isSafeInteger(ms) && ms >= 0
    ? (BigInt(ms) * 1000000n + BigInt((match[2] ?? '').padEnd(9, '0'))).toString()
    : null;
}
export function normalizeSquareCount(
  binding: SquareBinding,
  count: SquareCount,
  mappings: readonly SquareMapping[],
  eligibility: SquareEligibility,
) {
  checkSquareLocation(binding, count.location_id);
  if (count.state !== 'IN_STOCK') throw new SquareReadError('unsupported');
  const mapped = mappingFor(binding, count.location_id, count.catalog_object_id, null, mappings);
  const variantKey = squareVariantKey(count.location_id, count.catalog_object_id, null);
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: `${count.location_id}:${count.catalog_object_id}`,
    kind: 'maintained_count',
    state: 'active',
    revision: {
      id: count.calculated_at ?? 'unknown',
      sequence: squareCountSequence(count.calculated_at),
    },
    occurredAt: count.calculated_at ?? null,
    businessDate: null,
    transformVersion: 'square-2026-09-16-count-calculated-identity-v2',
    amount: null,
    eligibility,
    lines: [
      {
        id: count.catalog_object_id,
        catalogItemId: count.catalog_object_id,
        variantKey,
        label: count.catalog_object_id,
        quantity: canonical(count.quantity),
        unit: mapped?.sourceUnit ?? null,
        unsupported: null,
        mapping: mapped?.mapping && variantKey ? { ...mapped.mapping, variantKey } : null,
        authority: mapped?.authority ?? null,
      },
    ],
  });
}
export function normalizeSquareRefund(
  binding: SquareBinding,
  refund: SquareRefund,
  eligibility: SquareEligibility,
) {
  checkSquareLocation(binding, refund.location_id);
  if (refund.status !== 'COMPLETED') throw new SquareReadError('not_completed');
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: refund.id,
    kind: 'financial_refund',
    state: 'active',
    revision: { id: refund.updated_at ?? refund.created_at ?? 'unknown', sequence: null },
    occurredAt: refund.created_at ?? null,
    businessDate: null,
    transformVersion: 'square-2026-09-16-refund-v1',
    amount: money(refund.amount_money),
    eligibility,
    lines: [],
  });
}
export function normalizeSquareReturn(
  binding: SquareBinding,
  adjustment: SquareAdjustment,
  mappings: readonly SquareMapping[],
  eligibility: SquareEligibility,
) {
  checkSquareLocation(binding, adjustment.location_id);
  if (
    adjustment.from_state !== 'SOLD' ||
    adjustment.to_state !== 'IN_STOCK' ||
    adjustment.catalog_object_type !== 'ITEM_VARIATION'
  )
    throw new SquareReadError('unsupported');
  const mapped = mappingFor(
    binding,
    adjustment.location_id,
    adjustment.catalog_object_id,
    null,
    mappings,
  );
  const variantKey = squareVariantKey(adjustment.location_id, adjustment.catalog_object_id, null);
  // Inventory adjustments are editable but expose no revision counter. Preserve
  // explicit restocking evidence in review without inventing ordering/effects.
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: adjustment.id,
    kind: 'physical_return',
    state: 'active',
    revision: { id: adjustment.created_at ?? 'unknown', sequence: null },
    occurredAt: adjustment.occurred_at ?? null,
    businessDate: null,
    transformVersion: 'square-2026-09-16-return-adjustment-identity-v2',
    amount: null,
    eligibility,
    lines: [
      {
        id: adjustment.id,
        catalogItemId: adjustment.catalog_object_id,
        variantKey,
        label: adjustment.catalog_object_id,
        quantity: canonical(adjustment.quantity),
        unit: mapped?.sourceUnit ?? null,
        unsupported: null,
        mapping: mapped?.mapping && variantKey ? { ...mapped.mapping, variantKey } : null,
        authority: mapped?.authority ?? null,
      },
    ],
  });
}
