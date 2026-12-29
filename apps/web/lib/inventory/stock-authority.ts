import { z } from 'zod';

const text = z.string().trim().min(1).max(200);
const quantity = z.string().regex(/^(0|[1-9]\d{0,8})$/);
const mode = z.enum(['movement_derived', 'upstream_count_reconciled']);
const command = {
  requestId: z.uuid(),
  connectionId: z.uuid(),
  itemId: z.uuid(),
  mode,
};
const count = {
  quantity,
  asOf: z.iso.datetime({ offset: true }),
  watermark: z.string().trim().min(1).max(300),
  evidence: z.string().trim().min(5).max(2000),
};
export const stockCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...command, action: z.enum(['shadow', 'pause']) }),
  z.strictObject({ ...command, ...count, action: z.enum(['activate', 'recount']) }),
  z.strictObject({
    ...command,
    action: z.literal('non_sale'),
    quantity: z.string().regex(/^[1-9]\d{0,8}$/),
    asOf: count.asOf,
    evidence: count.evidence,
    kind: z.enum(['waste', 'internal_consumption']),
    independentRemoval: z.literal(true),
  }),
]);
export const stockMappingSchema = z.strictObject({
  connectionId: z.uuid(),
  itemId: z.uuid(),
  catalogId: text,
  variantKey: text,
  fromUnit: z.string().trim().min(1).max(100),
  numerator: z.string().regex(/^[1-9]\d{0,37}$/),
  denominator: z.string().regex(/^[1-9]\d{0,37}$/),
  evidence: count.evidence,
});
export const stockRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('map'), input: stockMappingSchema }),
  z.strictObject({ operation: z.literal('control'), input: stockCommandSchema }),
  z.strictObject({
    operation: z.literal('receive'),
    input: z.strictObject({
      requestId: z.uuid(),
      connectionId: z.uuid(),
      recommendationId: z.uuid(),
      ...count,
      receivedQuantity: z.string().regex(/^[1-9]\d{0,5}$/),
      receiptIncludedInCount: z.literal(true),
    }),
  }),
]);
export const stockControlsSchema = z.strictObject({
  activationAvailable: z.boolean(),
  issues: z.array(
    z.strictObject({
      intakeId: z.uuid(),
      connectionId: z.uuid(),
      objectId: z.string(),
      reason: z.string(),
    }),
  ),
  connections: z.array(
    z.strictObject({ id: z.uuid(), provider: z.enum(['clover', 'square']), status: z.string() }),
  ),
  items: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      unit: z.string(),
      quantity: z.number().int(),
      receipts: z.array(
        z.strictObject({ id: z.uuid(), expectedQuantity: z.number().int().nullable() }),
      ),
      mappings: z.array(
        z.strictObject({
          connectionId: z.uuid(),
          catalogId: text,
          variantKey: text,
          fromUnit: z.string(),
          numerator: z.string(),
          denominator: z.string(),
          version: z.uuid(),
        }),
      ),
      authority: z
        .strictObject({
          connectionId: z.uuid(),
          mode,
          state: z.enum(['shadow', 'live', 'paused']),
          revision: z.number().int(),
          asOf: z.string().nullable(),
          watermark: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
  next: z.uuid().nullable(),
});
export type StockControls = z.infer<typeof stockControlsSchema>;
