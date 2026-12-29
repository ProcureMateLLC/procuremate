/**
 * IO shell for the `timeline-activity` chat tool (PM-277). Assembles the same
 * inputs as the `/timeline` page (recent changes + transfers + item/room/user
 * maps), runs the SHARED pure pipeline — buildChangeRows → filterChangeRows →
 * groupChangeRows → compactActivityRows — and returns WHO-first events. Reads
 * only; org isolation via the caller's RLS-scoped client.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { deriveUserName } from '@/components/design/format';
import {
  buildChangeRows,
  filterChangeRows,
  groupChangeRows,
  type ChangeRow,
  type ItemMeta,
  type RawChange,
  type RawTransfer,
} from './changes';
import {
  compactActivityRows,
  resolveRef,
  toChangeFilter,
  type ActivityEvent,
  type ActivityQuery,
} from './activity';

interface Sb {
  from: SupabaseClient['from'];
}

/** Same recent-window bound as the /timeline page. */
const FETCH_LIMIT = 300;

export interface TimelineActivityDetail {
  row: ChangeRow;
  children: Extract<ChangeRow, { kind: 'change' }>[];
  onHand: number | null;
  unit: string | null;
  rawChangeIds: string[];
  note: string | null;
}

export interface TimelineActivityResult {
  events: ActivityEvent[];
  /** The room name actually matched when `location` was given. */
  room: string | null;
  /** On a room miss: the org's room names, so Argus can offer them. */
  availableRooms?: string[];
  /** The person actually matched when `person` was given. */
  person: string | null;
  /** On a person miss: the org's people names. */
  availablePeople?: string[];
  /** True when the 50-event output or either 300-row source read was capped. */
  truncated: boolean;
  /** Opt-in projection data; the shared pipeline remains the event source. */
  details?: ReadonlyMap<string, TimelineActivityDetail>;
}

export async function loadTimelineActivity(
  sb: Sb,
  organizationId: string,
  query: ActivityQuery,
  options: { details?: boolean; includeCameraInfo?: boolean } = {},
): Promise<TimelineActivityResult> {
  const [
    { data: items, error: itemsErr },
    { data: changes, error: changesErr },
    { data: transfers, error: transfersErr },
    { data: rooms, error: roomsErr },
    { data: users, error: usersErr },
    { data: cameraEvents, error: cameraEventsErr },
  ] = await Promise.all([
    sb
      .from('inventory_items')
      .select('id, display_name, quantity_on_hand, room_id, unit')
      .eq('organization_id', organizationId),
    sb
      .from('inventory_changes')
      .select(
        'id, inventory_item_id, quantity_delta, source, created_at, transfer_id, created_by, notes, undo_of_change_id',
      )
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(FETCH_LIMIT),
    sb
      .from('transfers')
      .select('id, display_name, quantity, from_room_id, to_room_id, created_at, created_by, notes')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(FETCH_LIMIT),
    sb.from('rooms').select('id, name').eq('organization_id', organizationId),
    sb.from('users').select('id, name, email').eq('organization_id', organizationId),
    sb
      .from('inference_results')
      .select('id, captured_at, source_room_id, summary')
      .eq('organization_id', organizationId)
      .eq('status', 'approved')
      .eq('summary->>event_type', 'rearranged')
      .order('captured_at', { ascending: false })
      .limit(FETCH_LIMIT),
  ]);
  const firstErr =
    itemsErr ?? changesErr ?? transfersErr ?? roomsErr ?? usersErr ?? cameraEventsErr;
  if (firstErr) throw new Error(firstErr.message);

  const itemRows = (items ?? []) as {
    id: string;
    display_name: string | null;
    quantity_on_hand: number | null;
    room_id: string | null;
    unit?: string | null;
  }[];
  const roomRows = (rooms ?? []) as { id: string; name: string }[];
  const userRows = (users ?? []) as { id: string; name: string | null; email: string }[];
  const changeRows = (changes ?? []) as RawChange[];
  const transferRows = (transfers ?? []) as (RawTransfer & { notes?: string | null })[];
  const cameraRows = (cameraEvents ?? []) as {
    id: string;
    captured_at: string;
    source_room_id: string | null;
    summary: unknown;
  }[];

  // Same fallback as the /timeline "who" chip: real name, else a friendly
  // name derived from the email.
  const personName = (u: { name: string | null; email: string }): string => {
    const trimmed = u.name?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : deriveUserName(u.email);
  };
  const people = userRows.map((u) => ({ id: u.id, name: personName(u) }));

  // Resolve the room/person names BEFORE the heavy shaping — a miss returns the
  // available options so Argus asks instead of answering from a guess.
  const selectedRoom = query.roomId ? roomRows.find((room) => room.id === query.roomId) : undefined;
  const roomRef = query.roomId
    ? selectedRoom
      ? { kind: 'match' as const, ...selectedRoom }
      : { kind: 'miss' as const, available: [] }
    : resolveRef(roomRows, query.location);
  if (roomRef.kind === 'miss') {
    return {
      events: [],
      room: null,
      availableRooms: roomRef.available,
      person: null,
      truncated: false,
    };
  }
  const personRef = resolveRef(people, query.person);
  if (personRef.kind === 'miss') {
    return {
      events: [],
      room: null,
      person: null,
      availablePeople: personRef.available,
      truncated: false,
    };
  }

  const onHand = new Map(itemRows.map((i) => [i.id, i.quantity_on_hand ?? 0]));
  const itemMeta = new Map<string, ItemMeta>(
    itemRows.map((i) => [i.id, { name: i.display_name ?? '—', roomId: i.room_id ?? null }]),
  );
  const roomNames = new Map(roomRows.map((r) => [r.id, r.name]));
  const actorNames = new Map(people.map((p) => [p.id, p.name]));

  const roomId = roomRef.kind === 'match' ? roomRef.id : undefined;
  const personId = personRef.kind === 'match' ? personRef.id : undefined;

  const rawRows = buildChangeRows({
    changes: changeRows,
    transfers: transferRows,
    itemMeta,
    roomNames,
    onHand,
    actorNames,
    cameraEvents: cameraRows.map((event) => ({
      id: event.id,
      captured_at: event.captured_at,
      room_id: event.source_room_id,
      detail: cameraDetail(event.summary),
    })),
  });
  const rows = groupChangeRows(
    filterChangeRows(
      options.includeCameraInfo === false
        ? rawRows.filter((row) => row.kind !== 'camera_info')
        : rawRows,
      toChangeFilter(query, roomId, personId, Date.now()),
    ),
  );

  const compacted = compactActivityRows(rows, roomNames, {
    direction: query.direction,
    source: query.source,
    roomId,
    limit: 51,
  });
  const sourceReadsCapped =
    changeRows.length >= FETCH_LIMIT ||
    transferRows.length >= FETCH_LIMIT ||
    cameraRows.length >= FETCH_LIMIT;

  let details: Map<string, TimelineActivityDetail> | undefined;
  if (options.details) {
    const itemsById = new Map(itemRows.map((item) => [item.id, item]));
    const changesById = new Map(
      rawRows.filter((row) => row.kind === 'change').map((row) => [row.id, row]),
    );
    const transferNotes = new Map(transferRows.map((row) => [row.id, row.notes ?? null]));
    const visibleIds = new Set(compacted.slice(0, 50).map((event) => event.id));
    details = new Map(
      rows
        .filter((row) => visibleIds.has(row.id))
        .map((row) => {
          const item = row.kind === 'change' && row.itemId ? itemsById.get(row.itemId) : undefined;
          const rawChangeIds =
            row.kind === 'change'
              ? (row.rawChangeIds ?? [row.id])
              : row.kind === 'transfer'
                ? changeRows
                    .filter((change) => change.transfer_id === row.id)
                    .map((change) => change.id)
                : [];
          return [
            row.id,
            {
              row,
              children:
                row.kind === 'change' && rawChangeIds.length > 1
                  ? rawChangeIds.flatMap((id) => {
                      const child = changesById.get(id);
                      return child ? [child] : [];
                    })
                  : [],
              onHand: item?.quantity_on_hand ?? null,
              unit: item?.unit ?? null,
              rawChangeIds,
              note:
                row.kind === 'change'
                  ? (row.note ?? null)
                  : row.kind === 'camera_info'
                    ? row.detail
                    : (transferNotes.get(row.id) ?? null),
            },
          ];
        }),
    );
  }

  return {
    events: compacted.slice(0, 50),
    room: roomRef.kind === 'match' ? roomRef.name : null,
    person: personRef.kind === 'match' ? personRef.name : null,
    truncated: sourceReadsCapped || compacted.length > 50,
    ...(details ? { details } : {}),
  };
}

function cameraDetail(summary: unknown): string {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return 'Items moved within the camera view. Inventory counts did not change.';
  }
  const displayText = (summary as Record<string, unknown>).display_text;
  return typeof displayText === 'string' && displayText.trim()
    ? displayText.trim()
    : 'Items moved within the camera view. Inventory counts did not change.';
}
