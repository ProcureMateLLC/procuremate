import type { Href } from 'expo-router';

import type { MobileDestination, MobileReviewSource } from '@procuremate/shared-types';

import { encodeRouteUuid, parseRouteUuid } from './route-id';

const homeHref: Href = { pathname: '/home' };
const trackFilters = new Set(['inventory', 'needs_review', 'rooms']);
const buyFilters = new Set(['buy', 'move', 'orders']);
const reportKeys = new Set(['usage', 'savings', 'spend', 'suppliers']);
const reviewSources = new Set<MobileReviewSource>(['camera_event', 'inference_result']);
const LANDED_MOBILE_DESTINATION_SCREENS = [
  'home',
  'track',
  'buy',
  'more',
  'timeline',
  'item',
  'room',
  'review',
  'reports',
  'report',
  'requests',
  'request',
  'receiving',
  'receiving-detail',
  'argus',
  'notifications',
  'notification',
  'profile',
  'settings',
  'invoices',
  'invoice',
  'recount',
] as const;

type LandedMobileDestinationScreen = (typeof LANDED_MOBILE_DESTINATION_SCREENS)[number];
export type LandedMobileDestination = Extract<
  MobileDestination,
  { screen: LandedMobileDestinationScreen }
>;
const landedMobileDestinationScreens = new Set<string>(LANDED_MOBILE_DESTINATION_SCREENS);

/**
 * Turns untrusted API, notification, and deep-link payloads into safe native routes.
 * Invalid values always resolve to Home rather than entering the router unchecked.
 */
export function toRouterHref(value: unknown): Href {
  const destination = parseMobileDestination(value);
  return destination === null ? homeHref : serializeDestination(destination);
}

function serializeDestination(destination: LandedMobileDestination): Href {
  switch (destination.screen) {
    case 'home':
      return homeHref;
    case 'track':
      return { pathname: '/track', params: { tab: destination.filter } };
    case 'buy':
      return { pathname: '/buy', params: { tab: destination.filter } };
    case 'more':
      return { pathname: '/more' };
    case 'timeline':
      return { pathname: '/timeline' };
    case 'item':
      return { pathname: `/track/item/${encodeRouteUuid(destination.itemId)}` };
    case 'room':
      return { pathname: `/track/room/${encodeRouteUuid(destination.roomId)}` };
    case 'review':
      // The phone's own review card, keyed by the same source + id the web
      // review queue uses. `review_decision` gates the card's controls, not
      // whether the route exists — a flag-off build still lands here and
      // reads the record read-only (see the Review screen).
      return {
        pathname: `/track/review/${destination.source}/${encodeRouteUuid(destination.reviewId)}`,
      };
    case 'reports':
      return { pathname: '/reports' };
    case 'report':
      return { pathname: `/reports/${destination.reportKey}` };
    case 'requests':
      return { pathname: '/requests' };
    case 'request':
      return { pathname: `/requests/${encodeRouteUuid(destination.requestId)}` };
    case 'receiving':
      return { pathname: '/receiving' };
    case 'receiving-detail':
      return { pathname: `/receiving/${encodeRouteUuid(destination.receivingId)}` };
    case 'argus':
      return { pathname: '/argus' };
    case 'notifications':
      return { pathname: '/notifications' };
    case 'notification':
      return { pathname: `/notifications/${encodeRouteUuid(destination.notificationId)}` };
    case 'profile':
      return { pathname: '/profile' };
    case 'settings':
      return { pathname: '/settings' };
    case 'invoices':
      return { pathname: '/invoices' };
    case 'invoice':
      return { pathname: `/invoices/${encodeRouteUuid(destination.invoiceId)}` };
    case 'recount':
      // The whole plan. A single-room count is the same screen with a `room`
      // route param, reached from that room's detail — never from a payload.
      return { pathname: '/track/recount' };
  }
}

export function parseMobileDestination(value: unknown): LandedMobileDestination | null {
  if (
    !isRecord(value) ||
    typeof value.screen !== 'string' ||
    !landedMobileDestinationScreens.has(value.screen)
  ) {
    return null;
  }

  switch (value.screen) {
    case 'home':
    case 'more':
    case 'timeline':
    case 'requests':
    case 'receiving':
    case 'argus':
    case 'notifications':
    case 'profile':
    case 'settings':
    case 'invoices':
    case 'recount':
      return hasExactKeys(value, ['screen']) ? { screen: value.screen } : null;
    case 'track':
      return hasExactKeys(value, ['screen', 'filter']) && isTrackFilter(value.filter)
        ? { screen: 'track', filter: value.filter }
        : null;
    case 'buy':
      return hasExactKeys(value, ['screen', 'filter']) && isBuyFilter(value.filter)
        ? { screen: 'buy', filter: value.filter }
        : null;
    case 'item':
      return parseRequiredUuidDestination(value, 'item', 'itemId');
    case 'room':
      return parseRequiredUuidDestination(value, 'room', 'roomId');
    case 'request':
      return parseRequiredUuidDestination(value, 'request', 'requestId');
    case 'receiving-detail':
      return parseRequiredUuidDestination(value, 'receiving-detail', 'receivingId');
    case 'notification':
      return parseRequiredUuidDestination(value, 'notification', 'notificationId');
    case 'invoice':
      return parseRequiredUuidDestination(value, 'invoice', 'invoiceId');
    case 'review':
      return parseReviewDestination(value);
    case 'reports':
      return hasExactKeys(value, ['screen']) ? { screen: 'reports' } : null;
    case 'report':
      return hasExactKeys(value, ['screen', 'reportKey']) && isReportKey(value.reportKey)
        ? { screen: 'report', reportKey: value.reportKey }
        : null;
    default:
      return null;
  }
}

function parseRequiredUuidDestination(
  value: Record<string, unknown>,
  screen: 'item' | 'room' | 'request' | 'receiving-detail' | 'notification' | 'invoice',
  idKey: 'itemId' | 'roomId' | 'requestId' | 'receivingId' | 'notificationId' | 'invoiceId',
): LandedMobileDestination | null {
  const id = parseRouteUuid(value[idKey]);
  if (!hasExactKeys(value, ['screen', idKey]) || id === null) {
    return null;
  }

  switch (screen) {
    case 'item':
      return { screen, itemId: id };
    case 'room':
      return { screen, roomId: id };
    case 'request':
      return { screen, requestId: id };
    case 'receiving-detail':
      return { screen, receivingId: id };
    case 'notification':
      return { screen, notificationId: id };
    case 'invoice':
      return { screen, invoiceId: id };
  }
}

function parseReviewDestination(value: Record<string, unknown>): LandedMobileDestination | null {
  const reviewId = parseRouteUuid(value.reviewId);
  if (
    !hasExactKeys(value, ['screen', 'source', 'reviewId']) ||
    !isReviewSource(value.source) ||
    reviewId === null
  ) {
    return null;
  }
  return { screen: 'review', source: value.source, reviewId };
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const valueKeys = Object.keys(value);
  return valueKeys.length === keys.length && keys.every((key) => key in value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTrackFilter(value: unknown): value is 'inventory' | 'needs_review' | 'rooms' {
  return typeof value === 'string' && trackFilters.has(value);
}

function isBuyFilter(value: unknown): value is 'buy' | 'move' | 'orders' {
  return typeof value === 'string' && buyFilters.has(value);
}

function isReportKey(value: unknown): value is 'usage' | 'savings' | 'spend' | 'suppliers' {
  return typeof value === 'string' && reportKeys.has(value);
}

function isReviewSource(value: unknown): value is MobileReviewSource {
  return typeof value === 'string' && reviewSources.has(value as MobileReviewSource);
}

/**
 * The review-source guard for a route segment: an array (a repeated param),
 * an unknown source, or anything but a string reads as "no such record" — the
 * route shows its already-decided panel instead of asking the server.
 */
export function parseReviewSource(value: unknown): MobileReviewSource | null {
  return isReviewSource(value) ? value : null;
}
