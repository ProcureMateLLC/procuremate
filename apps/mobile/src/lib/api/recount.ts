import type { MobileRecountPlan } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * The server's recount plan, exactly as shaped (`.strict()` at every level):
 * every countable room with how fresh its last count is and whether the
 * server suggests counting it next. The phone decides nothing here — the
 * order, the tiers, and `suggested` all come from the server, and every
 * count the screen saves still goes through `commitScanCount`.
 */
const mobileCountFreshnessTierSchema = z.enum(['fresh', 'aging', 'stale', 'never']);

const mobileRecountRoomSchema: z.ZodType<MobileRecountPlan['rooms'][number]> = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    buildingName: z.string().min(1),
    itemCount: z.number().int().nonnegative(),
    lastCountedAt: z.string().datetime({ offset: true }).nullable(),
    freshness: z
      .object({
        tier: mobileCountFreshnessTierSchema,
        label: z.string().min(1),
        sublabel: z.string().min(1).nullable(),
      })
      .strict(),
    suggested: z.boolean(),
  })
  .strict();

export const mobileRecountPlanSchema: z.ZodType<MobileRecountPlan> = z
  .object({
    generatedAt: z.string().datetime({ offset: true }),
    rooms: z.array(mobileRecountRoomSchema),
  })
  .strict();

export function loadRecountPlan({
  client = defaultRecountClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileRecountPlan> {
  return client.get('/api/mobile/recount', mobileRecountPlanSchema, { signal });
}

const defaultRecountClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};
