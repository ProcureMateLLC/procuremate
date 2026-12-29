import { parseRouteUuid } from '../../lib/navigation/route-id';

/**
 * What `/track/recount` was asked to count. No `room` param walks the whole
 * plan; a `room` param counts that one room — and a param that is not a
 * room id (a repeated param, a stray string) still means "one room", one the
 * screen then reports as not here, rather than silently widening to every
 * room the person did not ask for.
 */
export type RecountTarget =
  Readonly<{ kind: 'plan' }> | Readonly<{ kind: 'room'; roomId: string | null }>;

export function parseRecountTarget(room: unknown): RecountTarget {
  if (room === undefined || room === '') return { kind: 'plan' };
  return { kind: 'room', roomId: parseRouteUuid(room) };
}
