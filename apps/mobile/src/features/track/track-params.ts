import type {
  MobileInventoryReviewFilter,
  MobileItemStatus,
  MobileItemVerdict,
  MobileTrackFilter,
} from '@procuremate/shared-types';
import type { ImperativeRouter } from 'expo-router';

import { encodeRouteUuid, parseRouteUuid } from '../../lib/navigation/route-id';

export type TrackParams = Readonly<{
  tab: MobileTrackFilter;
  q?: string;
  building?: string;
  room?: string;
  status?: MobileItemStatus;
  verdict?: MobileItemVerdict;
  review?: MobileInventoryReviewFilter;
}>;

const trackKeys = new Set(['tab', 'q', 'building', 'room', 'status', 'verdict', 'review']);
const trackTabs = new Set<MobileTrackFilter>(['inventory', 'needs_review', 'rooms']);
const statuses = new Set<MobileItemStatus>([
  'running_low',
  'getting_low',
  'plenty',
  'overstocked',
  'help_me',
]);
const verdicts = new Set<MobileItemVerdict>(['restock', 'move', 'ok']);
const reviewFilters = new Set<MobileInventoryReviewFilter>(['needs_review', 'conflict']);
const inventoryFilterKeys = ['q', 'building', 'room', 'status', 'verdict', 'review'] as const;

export function parseTrackParams(
  value: Record<string, string | string[] | undefined>,
): TrackParams | null {
  if (Object.keys(value).some((key) => !trackKeys.has(key))) return null;
  if (Object.values(value).some(Array.isArray)) return null;

  const tab = value.tab ?? 'inventory';
  if (typeof tab !== 'string' || !trackTabs.has(tab as MobileTrackFilter)) return null;
  if (tab !== 'inventory' && inventoryFilterKeys.some((key) => value[key] !== undefined)) {
    return null;
  }

  const q = typeof value.q === 'string' ? value.q : undefined;
  if (q !== undefined && (q.trim().length === 0 || q.length > 200)) return null;

  const building = typeof value.building === 'string' ? value.building : undefined;
  const room = typeof value.room === 'string' ? value.room : undefined;
  if (value.building !== undefined && building === undefined) return null;
  if (value.room !== undefined && room === undefined) return null;
  if (building !== undefined && parseRouteUuid(building) === null) return null;
  if (room !== undefined && parseRouteUuid(room) === null) return null;

  const status = typeof value.status === 'string' ? value.status : undefined;
  const verdict = typeof value.verdict === 'string' ? value.verdict : undefined;
  const review = typeof value.review === 'string' ? value.review : undefined;
  if (value.status !== undefined && status === undefined) return null;
  if (value.verdict !== undefined && verdict === undefined) return null;
  if (value.review !== undefined && review === undefined) return null;
  if (status !== undefined && !statuses.has(status as MobileItemStatus)) return null;
  if (verdict !== undefined && !verdicts.has(verdict as MobileItemVerdict)) return null;
  if (review !== undefined && !reviewFilters.has(review as MobileInventoryReviewFilter))
    return null;

  return {
    tab: tab as MobileTrackFilter,
    ...(q === undefined ? {} : { q }),
    ...(building === undefined ? {} : { building }),
    ...(room === undefined ? {} : { room }),
    ...(status === undefined ? {} : { status: status as MobileItemStatus }),
    ...(verdict === undefined ? {} : { verdict: verdict as MobileItemVerdict }),
    ...(review === undefined ? {} : { review: review as MobileInventoryReviewFilter }),
  };
}

/** Update controls in place: replacing the route would unmount the focused search input. */
export function updateTrackParams(
  router: Pick<ImperativeRouter, 'setParams'>,
  params: TrackParams,
): void {
  router.setParams({
    q: undefined,
    building: undefined,
    room: undefined,
    status: undefined,
    verdict: undefined,
    review: undefined,
    ...serializeTrackParams(params),
  });
}

export function replaceTrackParams(
  router: Pick<ImperativeRouter, 'replace'>,
  params: TrackParams,
): void {
  router.replace({ pathname: '/track', params: serializeTrackParams(params) });
}

export function serializeTrackParams(params: TrackParams): Record<string, string> {
  const serialized: Record<string, string> = { tab: params.tab };
  if (params.q !== undefined) serialized.q = params.q;
  if (params.building !== undefined) serialized.building = encodeRouteUuid(params.building);
  if (params.room !== undefined) serialized.room = encodeRouteUuid(params.room);
  if (params.status !== undefined) serialized.status = params.status;
  if (params.verdict !== undefined) serialized.verdict = params.verdict;
  if (params.review !== undefined) serialized.review = params.review;
  return serialized;
}
