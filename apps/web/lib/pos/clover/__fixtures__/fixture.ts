import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  cloverLineSchema,
  cloverOrderSchema,
  type CloverBinding,
  type CloverMapping,
} from '../contracts';
import { parseCloverJson } from '../read';
export const binding: CloverBinding = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  connectionId: '00000000-0000-4000-8000-000000000002',
  provider: 'clover',
  merchantId: 'MERCHANT1',
  environment: 'sandbox',
  grants: { orders: true, payments: true, inventory: true },
};
export const eligibility = {
  ownAnalytics: true,
  ownPersonalization: false,
  crossOrg: false,
  modelTraining: false,
} as const;
export const id = '00000000-0000-4000-8000-000000000003';
export const mappings: CloverMapping[] = [
  {
    merchantId: 'MERCHANT1',
    itemId: 'CABLE1M',
    sourceUnit: 'box',
    authority: null,
    mapping: {
      catalogItemId: 'CABLE1M',
      variantKey: 'CABLE1M',
      inventoryItemId: id,
      productId: id,
      roomId: id,
      verifiedBy: id,
      version: 'v1',
      conversion: {
        fromUnit: 'box',
        toUnit: 'each',
        numerator: '12',
        denominator: '1',
        evidenceId: 'verified-pack',
      },
    },
  },
];
export function sale() {
  return z
    .object({ order: cloverOrderSchema, lines: z.array(cloverLineSchema) })
    .parse(parseCloverJson(readFileSync(new URL('./sale.json', import.meta.url), 'utf8')));
}

export function requestUrl(input: Parameters<typeof fetch>[0] | undefined): string {
  if (!input) throw Error('Missing fixture request');
  return input instanceof Request ? input.url : input.toString();
}
