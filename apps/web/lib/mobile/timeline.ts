import type {
  MobileTimelineChangeDetail,
  MobileTimelineEventDetail,
  MobileTimelinePage,
} from '@procuremate/shared-types';
import { z } from 'zod';
import type { ActivityQuery } from '@/lib/history/activity';
import type { TimelineActivityDetail, TimelineActivityResult } from '@/lib/history/activity-load';
import type { ChangeRow } from '@/lib/history/changes';
import { isUndoableChange } from '@/lib/inventory/build-timeline';
import { humanizeChangeNote } from '@/lib/inventory/change-note';

export interface MobileTimelineQuery extends ActivityQuery {
  details?: '1';
}

const optionalFilter = z.string().trim().min(1).max(200).optional();
const timelineQuerySchema = z.object({
  roomId: z.string().uuid().optional(),
  item: optionalFilter,
  location: optionalFilter,
  person: optionalFilter,
  days: z.coerce.number().int().min(1).max(365).optional(),
  direction: z.enum(['in', 'out', 'moves', 'all']).optional(),
  source: z.enum(['all', 'camera', 'manual', 'deliveries']).optional(),
  details: z.literal('1').optional(),
});

export function parseMobileTimelineQuery(searchParams: URLSearchParams): MobileTimelineQuery {
  return timelineQuerySchema.parse({
    roomId: searchParams.get('roomId') ?? undefined,
    item: searchParams.get('item') ?? undefined,
    location: searchParams.get('location') ?? undefined,
    person: searchParams.get('person') ?? undefined,
    days: searchParams.get('days') ?? undefined,
    direction: searchParams.get('direction') ?? undefined,
    source: searchParams.get('source') ?? undefined,
    details: searchParams.get('details') ?? undefined,
  });
}

export function buildMobileTimeline(
  input: TimelineActivityResult,
  includeDetails = false,
): MobileTimelinePage {
  return {
    events: input.events
      .filter((event) => includeDetails || event.event !== 'rearranged')
      .map((event) => ({
        id: event.id,
        when: event.when,
        event: event.event as MobileTimelinePage['events'][number]['event'],
        source: event.source,
        item: event.item,
        quantity: event.quantity,
        delta: event.delta ?? null,
        room: event.room ?? null,
        fromRoom: event.fromRoom ?? null,
        toRoom: event.toRoom ?? null,
        who: event.who,
        count: event.count ?? 1,
        ...(includeDetails && input.details?.has(event.id)
          ? { detail: buildDetail(input.details.get(event.id)!) }
          : {}),
      })),
    matchedRoom: input.room,
    matchedPerson: input.person,
    availableRooms: input.availableRooms ?? [],
    availablePeople: input.availablePeople ?? [],
    truncated: input.truncated,
  };
}

function buildChangeDetail(
  row: Extract<ChangeRow, { kind: 'change' }>,
  onHand: number | null,
): MobileTimelineChangeDetail {
  return {
    id: row.id,
    when: row.createdAt,
    delta: row.delta,
    before: onHand === null ? null : row.before,
    after: onHand === null ? null : row.after,
    source: row.source,
    note: humanizeChangeNote(row.note),
    actorId: row.actorId ?? null,
    who: row.actorName ?? null,
    undoOfChangeId: row.undoOfChangeId ?? null,
    undoneByChangeId: row.undoneByChangeId ?? null,
    undoable:
      Boolean(row.itemId) &&
      onHand !== null &&
      isUndoableChange({
        source: row.source,
        transferId: null,
        delta: row.delta,
        onHand,
        alreadyUndone: Boolean(row.undoneByChangeId),
      }),
  };
}

function buildDetail(input: TimelineActivityDetail): MobileTimelineEventDetail {
  const { row, onHand } = input;
  const change = row.kind === 'change' ? buildChangeDetail(row, onHand) : null;
  return {
    kind: row.kind,
    state:
      row.kind === 'camera_info'
        ? 'count_unchanged'
        : row.kind === 'change' && row.undoneByChangeId
          ? 'corrected'
          : row.kind === 'change' && (row.undoOfChangeId || row.source === 'correction')
            ? 'correction'
            : 'applied',
    before: change?.before ?? null,
    after: change?.after ?? null,
    unit: input.unit,
    itemId: row.kind === 'change' ? row.itemId : null,
    roomId: row.kind === 'transfer' ? null : row.roomId,
    fromRoomId: row.kind === 'transfer' ? row.fromRoomId : null,
    toRoomId: row.kind === 'transfer' ? row.toRoomId : null,
    actorId: row.actorId ?? null,
    note: humanizeChangeNote(input.note),
    rawChangeIds: input.rawChangeIds,
    undoOfChangeId: change?.undoOfChangeId ?? null,
    undoneByChangeId: change?.undoneByChangeId ?? null,
    undoable: input.children.length === 0 && (change?.undoable ?? false),
    children: input.children.map((child) => buildChangeDetail(child, onHand)),
  };
}
