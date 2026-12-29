/**
 * Argus timeline awareness (PM-277, pure). Shapes the org-wide activity feed —
 * the same `ChangeRow[]` the `/timeline` page builds — into compact, WHO-first
 * events the `timeline-activity` chat tool returns, so Argus can answer
 * accountability questions ("who moved soda yesterday?", "what came into
 * Basement Storage this week?") from one implementation.
 *
 * Direction semantics live HERE, not in `ChangeFilter`: the history filter's
 * 'in'/'out' actions hide transfer rows entirely, but "what came INTO room X"
 * must include moves whose destination is X. So the loader filters with
 * direction left open and this module applies in/out per row kind.
 */

import type { ChangeRow, ChangeFilter } from './changes';
import { classifyLedgerEvent } from '@/lib/inventory/ledger';

export type ActivitySourceFilter = 'all' | 'camera' | 'manual' | 'deliveries';
type ActivityEventSource = 'camera' | 'manual' | 'delivery' | 'move' | 'other';

export interface ActivityQuery {
  roomId?: string;
  item?: string;
  location?: string;
  person?: string;
  days?: number;
  direction?: 'in' | 'out' | 'moves' | 'all';
  source?: ActivitySourceFilter;
}

export interface NamedRef {
  id: string;
  name: string;
}

export type RefResolution =
  | { kind: 'none' }
  | { kind: 'match'; id: string; name: string }
  | { kind: 'miss'; available: string[] };

/**
 * Resolve a user-stated room/person name against the org's refs: exact
 * (case-insensitive) first, then a unique substring match; anything else —
 * unknown OR ambiguous — misses with the available names so Argus can relay
 * the options instead of guessing.
 */
export function resolveRef(refs: NamedRef[], query: string | undefined): RefResolution {
  const q = query?.trim().toLowerCase() ?? '';
  if (!q) return { kind: 'none' };
  const exact = refs.filter((r) => r.name.trim().toLowerCase() === q);
  const picks = exact.length > 0 ? exact : refs.filter((r) => r.name.toLowerCase().includes(q));
  if (picks.length === 1) return { kind: 'match', id: picks[0]!.id, name: picks[0]!.name };
  return { kind: 'miss', available: refs.map((r) => r.name) };
}

/** Map the tool query onto the history view's filter. in/out stay open here (see header). */
export function toChangeFilter(
  q: ActivityQuery,
  roomId: string | undefined,
  personId: string | undefined,
  nowMs: number,
): ChangeFilter {
  return {
    action: q.direction === 'moves' ? 'transfer' : undefined,
    itemQuery: q.item,
    roomId,
    actorId: personId,
    cutoff: q.days && q.days > 0 ? nowMs - q.days * 86_400_000 : null,
  };
}

export interface ActivityEvent {
  id: string;
  when: string;
  /** received | consumed | adjusted | waste | sample | moved | rearranged */
  event: string;
  source: ActivityEventSource;
  item: string;
  /** Absolute units involved. */
  quantity: number;
  /** Signed delta — change rows only (a move is net-zero). */
  delta?: number;
  /** The item's room — change rows only. */
  room?: string | null;
  fromRoom?: string;
  toRoom?: string;
  who: string | null;
  /** >1 when a burst of same-item edits was collapsed into this event. */
  count?: number;
}

const DELIVERY_SOURCES = new Set(['vendor_delivery', 'purchased', 'grant_funded', 'donated']);

function changeEventSource(source: string | null): ActivityEventSource {
  if (source === 'camera') return 'camera';
  if (source === 'manual') return 'manual';
  if (source && DELIVERY_SOURCES.has(source)) return 'delivery';
  return 'other';
}

function sourceMatches(source: ActivityEventSource, filter: ActivitySourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'deliveries') return source === 'delivery';
  return source === filter;
}

export function compactActivityRows(
  rows: ChangeRow[],
  roomNames: Map<string, string>,
  opts: {
    direction?: 'in' | 'out' | 'moves' | 'all';
    source?: ActivitySourceFilter;
    roomId?: string;
    limit?: number;
  } = {},
): ActivityEvent[] {
  const dir = opts.direction ?? 'all';
  const sourceFilter = opts.source ?? 'all';
  const limit = opts.limit ?? 50;
  const out: ActivityEvent[] = [];

  for (const r of rows) {
    if (out.length >= limit) break;

    if (r.kind === 'camera_info') {
      if (dir !== 'all') continue;
      if (!sourceMatches('camera', sourceFilter)) continue;
      out.push({
        id: r.id,
        when: r.createdAt,
        event: 'rearranged',
        source: 'camera',
        item: r.name,
        quantity: 0,
        room: r.roomId ? (roomNames.get(r.roomId) ?? null) : null,
        who: null,
      });
      continue;
    }

    if (r.kind === 'transfer') {
      // A move is net-zero org-wide: under in/out it only counts relative to the
      // queried room (in = arrived there, out = left there).
      if (dir === 'in' && r.toRoomId !== opts.roomId) continue;
      if (dir === 'out' && r.fromRoomId !== opts.roomId) continue;
      if (!sourceMatches('move', sourceFilter)) continue;
      out.push({
        id: r.id,
        when: r.createdAt,
        event: 'moved',
        source: 'move',
        item: r.name,
        quantity: r.quantity,
        fromRoom: r.fromRoomName,
        toRoom: r.toRoomName,
        who: r.actorName ?? null,
      });
      continue;
    }

    if (dir === 'in' && r.delta <= 0) continue;
    if (dir === 'out' && r.delta >= 0) continue;
    if (dir === 'moves') continue;
    const source = changeEventSource(r.source);
    if (!sourceMatches(source, sourceFilter)) continue;

    out.push({
      id: r.id,
      when: r.createdAt,
      // Thread the note so an attributed room-QR pull reads as `consumed` here too,
      // matching the per-item Timeline — without it a guest take (source 'manual',
      // negative delta) would misclassify as an `adjusted` write-down.
      event: classifyLedgerEvent(r.source, r.delta, null, r.note),
      source,
      item: r.name,
      quantity: Math.abs(r.delta),
      delta: r.delta,
      room: r.roomId ? (roomNames.get(r.roomId) ?? null) : null,
      who: r.actorName ?? null,
      ...(r.count && r.count > 1 ? { count: r.count } : {}),
    });
  }

  return out;
}
