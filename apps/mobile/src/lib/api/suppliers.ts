import { z } from 'zod';
import { apiRequest } from './client';
import { encodeRouteUuid } from '../navigation/route-id';

const supplierSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  website: z.string().nullable(),
  contact_email: z.string().nullable(),
  notes: z.string().nullable(),
});
export type Supplier = z.infer<typeof supplierSchema>;
export type SupplierInput = Omit<Supplier, 'id'>;
const pageSchema = z.object({
  items: z.array(supplierSchema),
  total: z.number(),
  offset: z.number(),
  limit: z.number(),
});
const savedSchema = z.object({ id: z.string().uuid() });
export function loadSuppliers(
  offset: number,
  search: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  return apiRequest(
    `/api/mobile/vendors?limit=30&offset=${offset}&q=${encodeURIComponent(search.trim())}`,
    pageSchema,
    { signal },
  );
}
export function saveSupplier(input: SupplierInput, id: string | null, requestKey: string) {
  return apiRequest(
    id ? `/api/mobile/vendors/${encodeRouteUuid(id)}` : '/api/mobile/vendors',
    savedSchema,
    { method: id ? 'PATCH' : 'POST', body: input, idempotencyKey: requestKey },
  );
}
export function removeSupplier(id: string) {
  return apiRequest(
    `/api/mobile/vendors/${encodeRouteUuid(id)}`,
    z.object({ deleted: z.literal(true) }),
    { method: 'DELETE' },
  );
}
