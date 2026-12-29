import { z } from 'zod';
import { apiRequest } from './client';

const schema = z
  .object({
    enabled: z.boolean(),
    status: z.enum(['none', 'pending', 'processing', 'cancelled']),
    requestedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type AccountDeletionStatus = z.infer<typeof schema>;
export const loadAccountDeletion = () => apiRequest('/api/mobile/account-deletion', schema);
export const requestAccountDeletion = () =>
  apiRequest('/api/mobile/account-deletion', schema, {
    method: 'POST',
    body: { action: 'request', confirmation: 'DELETE MY ACCOUNT' },
  });
export const cancelAccountDeletion = () =>
  apiRequest('/api/mobile/account-deletion', schema, {
    method: 'POST',
    body: { action: 'cancel' },
  });
