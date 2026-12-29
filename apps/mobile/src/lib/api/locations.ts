import type { MobileLocationsResponse } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const mobileRoomSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    buildingId: z.string().uuid().nullable(),
    reservedKind: z.enum(['unassigned', 'receiving']).nullable(),
    canCapture: z.boolean(),
    cameraLive: z.boolean(),
    inventoryCount: z.number().int().nonnegative(),
    criticalCount: z.number().int().nonnegative(),
    moveCount: z.number().int().nonnegative(),
    lowCount: z.number().int().nonnegative(),
    attentionCount: z.number().int().nonnegative(),
  })
  .strict();

export const mobileLocationsResponseSchema: z.ZodType<MobileLocationsResponse> = z
  .object({
    buildings: z.array(
      z
        .object({
          id: z.string().uuid().nullable(),
          name: z.string().min(1),
          address: z.string().nullable(),
          inventoryCount: z.number().int().nonnegative(),
          criticalCount: z.number().int().nonnegative(),
          moveCount: z.number().int().nonnegative(),
          lowCount: z.number().int().nonnegative(),
          attentionCount: z.number().int().nonnegative(),
          rooms: z.array(mobileRoomSchema),
        })
        .strict(),
    ),
  })
  .strict();

export function loadLocations({
  client = defaultLocationsClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileLocationsResponse> {
  return client.get('/api/mobile/locations', mobileLocationsResponseSchema, { signal });
}

const defaultLocationsClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

export type LocationEdit =
  | { action: 'create_building'; name: string; address?: string }
  | { action: 'create_room'; name: string; buildingId: string }
  | { action: 'rename_building'; id: string; name: string; address?: string }
  | { action: 'rename_room'; id: string; name: string }
  | { action: 'move_room'; id: string; buildingId: string }
  | { action: 'delete_building' | 'delete_room'; id: string };

export function saveLocation(input: LocationEdit, requestId: string) {
  return apiRequest('/api/mobile/locations', z.object({ id: z.string().uuid() }).strict(), {
    method: 'POST',
    body: input,
    idempotencyKey: requestId,
  });
}
