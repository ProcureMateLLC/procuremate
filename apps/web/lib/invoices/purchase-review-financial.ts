import { z } from 'zod';
import { MINOR_PATTERN } from '@procuremate/shared-types';

// Private web review data, not an addition to installed mobile payloads.
export const financialTargetKind = z.enum([
  'verified_purchase',
  'cash_settlement',
  'order_commitment',
]);
export const financialTargetSchema = z.strictObject({
  id: z.uuid(),
  measureKind: financialTargetKind,
  amountMinor: z.string().regex(MINOR_PATTERN),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
  supplier: z.string(),
  reference: z.string().nullable(),
  businessDate: z.iso.date(),
  inventoryItemId: z.uuid().nullable(),
  canonicalItemId: z.uuid().nullable().optional(),
  itemName: z.string().nullable(),
  category: z.string().nullable(),
  unit: z.string().nullable(),
  buyerUserId: z.uuid().nullable(),
  allocations: z
    .array(
      z.strictObject({ targetEventId: z.uuid(), amountMinor: z.string().regex(MINOR_PATTERN) }),
    )
    .max(1000),
});
export type ReviewFinancialTarget = z.infer<typeof financialTargetSchema>;
export function originalUnallocatedMinor(payment: ReviewFinancialTarget): bigint {
  return (
    BigInt(payment.amountMinor) -
    payment.allocations.reduce((sum, allocation) => sum + BigInt(allocation.amountMinor), 0n)
  );
}

export function needsExplicitRefundAllocation(payment: ReviewFinancialTarget): boolean {
  return (
    payment.allocations.length > 1 ||
    (payment.allocations.length > 0 && originalUnallocatedMinor(payment) !== 0n)
  );
}
export const financialTargetsSchema = z.strictObject({
  targets: z.array(financialTargetSchema).max(1000),
  next: z.uuid().nullable(),
});

export function formatFinancialAmount(minor: string, exponent: number) {
  const negative = minor.startsWith('-');
  const digits = (negative ? minor.slice(1) : minor).padStart(exponent + 1, '0');
  return `${negative ? '-' : ''}${exponent ? `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}` : digits}`;
}
