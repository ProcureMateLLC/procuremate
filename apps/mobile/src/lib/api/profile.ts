import { z } from 'zod';
import { apiRequest } from './client';

const profileSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
export function updateProfileName(name: string) {
  return apiRequest('/api/mobile/profile', profileSchema, {
    method: 'PATCH',
    body: { name },
  });
}
