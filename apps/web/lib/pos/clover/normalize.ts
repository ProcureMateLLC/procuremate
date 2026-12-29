import { assertMoney } from '@procuremate/shared-types';
import { posSnapshotSchema, type PosLine, type PosSnapshot } from '../contracts';
import {
  cloverInstant,
  CloverReadError,
  type CloverBinding,
  type CloverEligibility,
  type CloverLine,
  type CloverMapping,
  type CloverOrder,
} from './contracts';

function canonicalDecimal(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  return /^-?0$/.test(trimmed) ? '0' : trimmed;
}
function mappingFor(
  itemId: string | null,
  binding: CloverBinding,
  mappings: readonly CloverMapping[],
) {
  const matches = mappings.filter(
    (m) => m.merchantId === binding.merchantId && m.itemId === itemId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
function exactAmount(amountMinor: string | null | undefined, currency: string | null | undefined) {
  if (amountMinor == null || currency == null) return null;
  // Clover v3 documents cents. Do not reinterpret a currency with a different exponent.
  const money = { amountMinor, currency, exponent: 2 };
  try {
    assertMoney(money);
    return money;
  } catch {
    return null;
  }
}
function mappedLine(
  line: CloverLine,
  binding: CloverBinding,
  mappings: readonly CloverMapping[],
): PosLine {
  const itemId = line.item?.id ?? null;
  const verified = mappingFor(itemId, binding, mappings);
  // quantitySold is explicit reporting evidence. unitQty alone requires historical
  // PER_UNIT evidence that the current, mutable catalog cannot supply.
  const quantity = canonicalDecimal(line.quantitySold);
  const sourceUnit = line.unitName ?? verified?.sourceUnit ?? null;
  const modifiersKnown = line.modifications !== undefined;
  return {
    id: line.id,
    catalogItemId: itemId,
    variantKey: itemId,
    label: line.name ?? itemId ?? 'Unidentified Clover line',
    quantity: modifiersKnown ? quantity : null,
    unit: sourceUnit,
    unsupported: line.modifications?.length ? 'modifier' : null,
    mapping: verified?.mapping ?? null,
    authority: verified?.authority ?? null,
  };
}

/** Payment/order notifications converge on this complete authoritative order. */
export function normalizeCloverOrder(
  binding: CloverBinding,
  order: CloverOrder,
  lines: readonly CloverLine[],
  mappings: readonly CloverMapping[],
  eligibility: CloverEligibility,
): PosSnapshot {
  if (order.merchant && order.merchant.id !== binding.merchantId)
    throw new CloverReadError('scope_mismatch');
  // Order.state is explicitly NOT enforced by Clover. A deleted record/payment void
  // is not sufficient physical-sale cancellation evidence either; require repair.
  if (
    !['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(order.paymentState) ||
    (order.deletedTimestamp != null && order.deletedTimestamp !== '0')
  )
    throw new CloverReadError('not_completed');
  if (!cloverInstant(order.modifiedTime)) throw new CloverReadError('invalid_response');
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: order.id,
    kind: 'sale',
    state: 'active',
    revision: { id: order.modifiedTime, sequence: order.modifiedTime },
    occurredAt: cloverInstant(order.createdTime),
    businessDate: null,
    transformVersion: 'clover-v3-order-created-v1',
    amount: exactAmount(order.total, order.currency),
    eligibility,
    lines: lines.map((line) => mappedLine(line, binding, mappings)),
  });
}

export function normalizeCloverRefund(
  refund: { id: string; amount?: string | null; createdTime?: string | null; voided?: boolean },
  currency: string | null,
  eligibility: CloverEligibility,
): PosSnapshot {
  // Refund lacks an authoritative revision counter. Preserve it, but do not invent
  // revision ordering, physical return or supplier-purchase money.
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: refund.id,
    kind: 'financial_refund',
    state: refund.voided ? 'voided' : 'active',
    revision: { id: refund.createdTime ?? 'unknown', sequence: null },
    occurredAt: cloverInstant(refund.createdTime),
    businessDate: null,
    transformVersion: 'clover-v3-refund-v1',
    amount: exactAmount(refund.amount, currency),
    eligibility,
    lines: [],
  });
}

export function normalizeCloverCount(
  binding: CloverBinding,
  count: { item: { id: string }; quantity?: string | null; modifiedTime: string },
  mappings: readonly CloverMapping[],
  eligibility: CloverEligibility,
  label?: string,
): PosSnapshot {
  const verified = mappingFor(count.item.id, binding, mappings);
  if (!cloverInstant(count.modifiedTime)) throw new CloverReadError('invalid_response');
  return posSnapshotSchema.parse({
    version: 'pos-shadow-v1',
    objectId: count.item.id,
    kind: 'maintained_count',
    state: 'active',
    revision: { id: count.modifiedTime, sequence: count.modifiedTime },
    occurredAt: cloverInstant(count.modifiedTime),
    businessDate: null,
    transformVersion: 'clover-v3-count-v1',
    amount: null,
    eligibility,
    lines: [
      {
        id: count.item.id,
        catalogItemId: count.item.id,
        variantKey: count.item.id,
        label: label ?? count.item.id,
        quantity: canonicalDecimal(count.quantity),
        unit: verified?.sourceUnit ?? null,
        unsupported: null,
        mapping: verified?.mapping ?? null,
        authority: verified?.authority ?? null,
      },
    ],
  });
}
