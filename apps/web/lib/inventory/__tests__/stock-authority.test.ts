import { describe, expect, it } from 'vitest';
import { stockCommandSchema, stockMappingSchema } from '../stock-authority';
const id = '11111111-1111-4111-8111-111111111111';
const command = {
  requestId: id,
  connectionId: id,
  itemId: id,
  mode: 'movement_derived',
  action: 'activate',
  quantity: '30',
  asOf: '2026-10-20T00:00:00Z',
  watermark: 'verified-25',
  evidence: 'Entire bottle pool counted by operator',
};
describe('stock authority command boundaries', () => {
  it('requires count cutoff, units, evidence and explicit independent removal', () => {
    expect(stockCommandSchema.safeParse(command).success).toBe(true);
    for (const changed of [
      { quantity: '1.5' },
      { quantity: '-1' },
      { watermark: '' },
      { asOf: '' },
      { organizationId: id },
      { paid: true },
      { action: 'unknown' },
    ])
      expect(stockCommandSchema.safeParse({ ...command, ...changed }).success).toBe(false);
    const removal = {
      requestId: id,
      connectionId: id,
      itemId: id,
      mode: 'movement_derived',
      action: 'non_sale',
      quantity: '2',
      asOf: command.asOf,
      evidence: command.evidence,
      kind: 'waste',
      independentRemoval: true,
    };
    expect(stockCommandSchema.safeParse(removal).success).toBe(true);
    expect(stockCommandSchema.safeParse({ ...removal, independentRemoval: false }).success).toBe(
      false,
    );
  });
  it('keeps exact rational conversions as strings and never defaults unknown packs to one', () => {
    const mapping = {
      connectionId: id,
      itemId: id,
      catalogId: 'bottle',
      variantKey: '500ml',
      fromUnit: 'pack',
      numerator: '12',
      denominator: '1',
      evidence: 'Printed carton size verified',
    };
    expect(stockMappingSchema.parse(mapping).numerator).toBe('12');
    expect(stockMappingSchema.safeParse({ ...mapping, numerator: null }).success).toBe(false);
    expect(stockMappingSchema.safeParse({ ...mapping, denominator: '0' }).success).toBe(false);
  });
});
