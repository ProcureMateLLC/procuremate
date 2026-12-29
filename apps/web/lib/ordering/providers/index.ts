import { zincAdapter } from './zinc/adapter';
import { ProviderNotConfiguredError } from '@/lib/ordering/provider';
import type { OrderProvider, ProviderKey } from '@/lib/ordering/provider';
import type { RetailerKey } from '@/lib/ordering/retailer';

/** Resolve persisted provider keys without pretending an unimplemented provider exists. */
export function getProvider(key: ProviderKey): OrderProvider {
  if (key === 'zinc') return zincAdapter;
  throw new ProviderNotConfiguredError(key);
}

/** Zinc is the implemented ordering provider. New providers join at this seam. */
export function providerForRetailer(retailer: RetailerKey): OrderProvider {
  if (zincAdapter.supports(retailer)) return zincAdapter;
  throw new ProviderNotConfiguredError('zinc');
}

export { zincAdapter };
