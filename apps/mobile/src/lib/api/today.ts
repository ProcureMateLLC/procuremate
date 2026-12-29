import type { MobileDestination, MobileToday } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import { mobileDestinationSchema } from './mobile-destination-schema';

type TodayClient = Pick<ApiClient, 'get'>;
type LoadTodayOptions = Readonly<{
  client?: TodayClient;
  signal?: AbortSignal;
}>;

// Pinned to MobileActionKind; TS forces the destination match and the card
// render to grow with it. Widening this enum in a `.strict()` response is an
// installed-build break — accepted while no store build exists (see the
// contract's note on MobileActionKind).
const mobileActionKindSchema = z.enum(['review', 'move', 'request', 'receiving', 'buy', 'recount']);

const mobileTodayCardSchema = z
  .object({
    id: mobileActionKindSchema,
    kind: mobileActionKindSchema,
    title: z.string().min(1),
    detail: z.string().min(1),
    count: z.number().int().positive(),
    tone: z.enum(['neutral', 'warn', 'err', 'violet']),
    destination: mobileDestinationSchema,
  })
  .strict()
  .superRefine((card, context) => {
    if (card.id !== card.kind) {
      context.addIssue({ code: 'custom', message: 'Today card identity does not match its kind' });
    }
    if (!destinationMatchesKind(card.kind, card.destination)) {
      context.addIssue({
        code: 'custom',
        message: 'Today card destination does not match its kind',
      });
    }
  });

function destinationMatchesKind(
  kind: MobileToday['cards'][number]['kind'],
  destination: MobileDestination,
): boolean {
  switch (kind) {
    case 'review':
      return destination.screen === 'track' && destination.filter === 'needs_review';
    case 'move':
      return destination.screen === 'buy' && destination.filter === 'move';
    case 'request':
      return destination.screen === 'requests';
    case 'receiving':
      return destination.screen === 'receiving';
    case 'buy':
      return destination.screen === 'buy' && destination.filter === 'buy';
    case 'recount':
      return destination.screen === 'recount';
  }
}

const mobileHomeRoomSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    buildingName: z.string().min(1),
    criticalCount: z.number().int().nonnegative(),
    attentionCount: z.number().int().nonnegative(),
  })
  .strict();

export const mobileTodaySchema: z.ZodType<MobileToday> = z
  .object({
    generatedAt: z.string().datetime({ offset: true }),
    cards: z.array(mobileTodayCardSchema),
    rooms: z.array(mobileHomeRoomSchema),
  })
  .strict();

export function loadToday({
  client = defaultTodayClient,
  signal,
}: LoadTodayOptions = {}): Promise<MobileToday> {
  return client.get('/api/mobile/today', mobileTodaySchema, { signal });
}

const defaultTodayClient: TodayClient = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};
