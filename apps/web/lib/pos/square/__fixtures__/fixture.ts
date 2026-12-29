import { readFileSync } from 'node:fs';
import { parseProviderJson } from '../../provider-json';
import { squareOrderSchema, type SquareBinding, type SquareMapping } from '../contracts';
export const binding: SquareBinding = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  connectionId: '00000000-0000-4000-8000-000000000002',
  provider: 'square',
  merchantId: 'MERCHANT1',
  environment: 'sandbox',
  locationIds: ['LOCATION1'],
  scopes: ['ORDERS_READ', 'PAYMENTS_READ', 'ITEMS_READ', 'INVENTORY_READ', 'MERCHANT_PROFILE_READ'],
};
export const id = '00000000-0000-4000-8000-000000000003';
export const eligibility = {
  ownAnalytics: true,
  ownPersonalization: false,
  crossOrg: false,
  modelTraining: false,
} as const;
export const mappings: SquareMapping[] = [
  {
    merchantId: 'MERCHANT1',
    locationId: 'LOCATION1',
    variationId: 'CABLE1M',
    catalogVersion: '1770000000000',
    sourceUnit: 'item',
    mapping: {
      catalogItemId: 'CABLE1M',
      variantKey: 'CABLE1M',
      inventoryItemId: id,
      productId: id,
      roomId: id,
      verifiedBy: id,
      version: 'v1',
      conversion: {
        fromUnit: 'item',
        toUnit: 'each',
        numerator: '12',
        denominator: '1',
        evidenceId: 'verified-pack',
      },
    },
    authority: null,
  },
];
export function sale() {
  return squareOrderSchema.parse(
    parseProviderJson(readFileSync(new URL('./sale.json', import.meta.url), 'utf8')),
  );
}
export function requestUrl(input: Parameters<typeof fetch>[0] | undefined) {
  if (!input) throw Error('Missing fixture request');
  return input instanceof Request ? input.url : input.toString();
}
export const access = () =>
  Promise.resolve({
    ...binding,
    status: 'active' as const,
    accessToken: 'fixture-access-never-sent',
  });
