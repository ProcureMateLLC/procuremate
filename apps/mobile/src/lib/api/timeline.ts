import type {
  MobileTimelineDirection,
  MobileTimelinePage,
  MobileTimelineSource,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

export interface MobileTimelineQuery {
  roomId?: string;
  item?: string;
  location?: string;
  person?: string;
  days?: number;
  direction?: MobileTimelineDirection;
  source?: MobileTimelineSource;
}

const mobileTimelineQuerySchema = z
  .object({
    roomId: z.string().uuid().optional(),
    item: z.string().trim().min(1).max(200).optional(),
    location: z.string().trim().min(1).max(200).optional(),
    person: z.string().trim().min(1).max(200).optional(),
    days: z.number().int().min(1).max(365).optional(),
    direction: z.enum(['in', 'out', 'moves', 'all']).optional(),
    source: z.enum(['all', 'camera', 'manual', 'deliveries']).optional(),
  })
  .strict();

const mobileTimelineChangeDetailSchema = z
  .object({
    id: z.string().min(1),
    when: z.string().datetime({ offset: true }),
    delta: z.number().finite(),
    before: z.number().finite().nullable(),
    after: z.number().finite().nullable(),
    source: z.string().nullable(),
    note: z.string().nullable(),
    actorId: z.string().nullable(),
    who: z.string().nullable(),
    undoOfChangeId: z.string().nullable(),
    undoneByChangeId: z.string().nullable(),
    undoable: z.boolean(),
  })
  .strict();

const mobileTimelineEventDetailSchema = z
  .object({
    kind: z.enum(['change', 'transfer', 'camera_info']),
    state: z.enum(['applied', 'corrected', 'correction', 'count_unchanged']),
    before: z.number().finite().nullable(),
    after: z.number().finite().nullable(),
    unit: z.string().nullable(),
    itemId: z.string().nullable(),
    roomId: z.string().nullable(),
    fromRoomId: z.string().nullable(),
    toRoomId: z.string().nullable(),
    actorId: z.string().nullable(),
    note: z.string().nullable(),
    rawChangeIds: z.array(z.string().min(1)),
    undoOfChangeId: z.string().nullable(),
    undoneByChangeId: z.string().nullable(),
    undoable: z.boolean(),
    children: z.array(mobileTimelineChangeDetailSchema),
  })
  .strict();

export const mobileTimelinePageSchema: z.ZodType<MobileTimelinePage> = z
  .object({
    events: z.array(
      z
        .object({
          id: z.string().min(1),
          when: z.string().datetime({ offset: true }),
          event: z.enum([
            'received',
            'consumed',
            'adjusted',
            'waste',
            'sample',
            'moved',
            'rearranged',
          ]),
          source: z.enum(['camera', 'manual', 'delivery', 'move', 'other']),
          item: z.string().min(1),
          quantity: z.number().finite(),
          delta: z.number().finite().nullable(),
          room: z.string().nullable(),
          fromRoom: z.string().nullable(),
          toRoom: z.string().nullable(),
          who: z.string().nullable(),
          count: z.number().int().nonnegative(),
          detail: mobileTimelineEventDetailSchema.optional(),
        })
        .strict(),
    ),
    matchedRoom: z.string().nullable(),
    matchedPerson: z.string().nullable(),
    availableRooms: z.array(z.string()),
    availablePeople: z.array(z.string()),
    truncated: z.boolean(),
  })
  .strict();

export function loadTimeline(
  query: MobileTimelineQuery,
  { client = defaultTimelineClient, signal }: MobileReadOptions = {},
): Promise<MobileTimelinePage> {
  const parsed = mobileTimelineQuerySchema.parse(query);
  const search = new URLSearchParams();
  if (parsed.roomId !== undefined) search.append('roomId', parsed.roomId);
  if (parsed.item !== undefined) search.append('item', parsed.item);
  if (parsed.location !== undefined) search.append('location', parsed.location);
  if (parsed.person !== undefined) search.append('person', parsed.person);
  if (parsed.days !== undefined) search.append('days', String(parsed.days));
  if (parsed.direction !== undefined) search.append('direction', parsed.direction);
  if (parsed.source !== undefined) search.append('source', parsed.source);
  search.append('details', '1');
  const suffix = `?${search.toString()}`;
  return client.get(`/api/mobile/timeline${suffix}`, mobileTimelinePageSchema, { signal });
}

const defaultTimelineClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};
