import { z } from 'zod';
import { apiRequest } from './client';
import type { MobileReadOptions } from './read-options';
const kindSchema = z.enum(['partial', 'wrong_item', 'damaged']);
const exceptionSchema = z
  .object({
    id: z.uuid(),
    kind: kindSchema,
    productName: z.string(),
    expectedQuantity: z.number(),
    usableQuantity: z.number(),
    rejectedQuantity: z.number(),
    notes: z.string(),
    createdAt: z.string(),
  })
  .strict();
export type DeliveryException = z.infer<typeof exceptionSchema>;
export interface DeliveryExceptionInput {
  recommendationId: string;
  kind: DeliveryException['kind'];
  usableQuantity: number;
  rejectedQuantity: number;
  notes: string;
}
export function loadDeliveryExceptions({ signal }: MobileReadOptions = {}) {
  return apiRequest('/api/mobile/receiving/exceptions', z.array(exceptionSchema), { signal });
}
export function receiveDeliveryException(body: DeliveryExceptionInput, requestKey: string) {
  return apiRequest('/api/mobile/receiving/exceptions', z.object({ exception_id: z.uuid() }), {
    method: 'POST',
    body,
    idempotencyKey: requestKey,
  });
}
export function resolveDeliveryException(id: string, note: string) {
  return apiRequest('/api/mobile/receiving/exceptions', z.object({ resolved: z.literal(true) }), {
    method: 'PATCH',
    body: { id, note },
  });
}
