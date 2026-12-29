import type { MobileReportKey, MobileReviewSource } from '@procuremate/shared-types';

import { parseRouteUuid } from './route-id';
import type { LandedMobileDestination } from './destination';

const approvedWebOrigin = 'https://www.procuremateai.com';
const reportKeys = new Set<MobileReportKey>(['usage', 'savings', 'spend', 'suppliers']);
const reviewSources = new Set<MobileReviewSource>(['camera_event', 'inference_result']);

export function parseMobileUrl(url: string): LandedMobileDestination | null {
  if (hasUnsafeRawRouteSyntax(url)) return null;

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (!isApprovedMobileOrigin(parsed, url) || parsed.hash.length > 0) return null;

  return matchApprovedPath(getPathname(parsed), parsed.searchParams);
}

function hasUnsafeRawRouteSyntax(rawUrl: string): boolean {
  if (rawUrl.includes('\\')) return true;

  const customRoute = /^procuremate:\/\/([^?#]*)/i.exec(rawUrl)?.[1];
  const webRoute = /^https:\/\/[^/?#]+(?:\/([^?#]*))?/i.exec(rawUrl)?.[1];
  const rawRoute = customRoute ?? webRoute;
  if (rawRoute === undefined) return false;

  return rawRoute.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

function isApprovedMobileOrigin(parsed: URL, rawUrl: string): boolean {
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.port.length > 0) {
    return false;
  }

  if (parsed.protocol === 'https:') {
    return hasApprovedRawHttpsAuthority(rawUrl) && parsed.origin === approvedWebOrigin;
  }

  return (
    parsed.protocol === 'procuremate:' &&
    parsed.hostname.length > 0 &&
    /^procuremate:\/\/[^/?#]+(?:[/?#]|$)/i.test(rawUrl)
  );
}

function hasApprovedRawHttpsAuthority(rawUrl: string): boolean {
  const match = /^https:\/\/([^/?#]*)/i.exec(rawUrl);
  const rawAuthority = match?.[1];

  return rawAuthority !== undefined && rawAuthority.toLowerCase() === 'www.procuremateai.com';
}

function getPathname(parsed: URL): string {
  if (parsed.protocol !== 'procuremate:' || parsed.hostname.length === 0) {
    return parsed.pathname;
  }
  return `/${parsed.hostname}${parsed.pathname}`;
}

function matchApprovedPath(
  pathname: string,
  searchParams: URLSearchParams,
): LandedMobileDestination | null {
  if (pathname === '/inventory') return parseTrackDestination(searchParams);
  if (!hasNoSearchParams(searchParams)) return null;

  const segments = pathname.split('/').slice(1);
  if (segments.length === 1 && segments[0] === 'timeline') return { screen: 'timeline' };
  if (segments.length === 1 && segments[0] === 'reports') return { screen: 'reports' };
  if (segments.length === 1 && segments[0] === 'requests') return { screen: 'requests' };
  if (segments.length === 1 && segments[0] === 'receiving') return { screen: 'receiving' };
  if (segments.length === 1 && segments[0] === 'argus') return { screen: 'argus' };
  if (segments.length === 1 && segments[0] === 'notifications') {
    return { screen: 'notifications' };
  }
  if (segments.length === 1 && segments[0] === 'profile') return { screen: 'profile' };
  if (segments.length === 1 && segments[0] === 'settings') return { screen: 'settings' };
  if (segments.length === 1 && segments[0] === 'invoices') return { screen: 'invoices' };

  if (segments.length === 2 && segments[0] === 'reports') {
    const reportKey = segments[1];
    return reportKey !== undefined && reportKeys.has(reportKey as MobileReportKey)
      ? { screen: 'report', reportKey: reportKey as MobileReportKey }
      : null;
  }

  if (segments.length === 2 && segments[0] === 'requests') {
    const requestId = decodeRouteUuid(segments[1]);
    return requestId === null ? null : { screen: 'request', requestId };
  }

  if (segments.length === 2 && segments[0] === 'receiving') {
    const receivingId = decodeRouteUuid(segments[1]);
    return receivingId === null ? null : { screen: 'receiving-detail', receivingId };
  }

  if (segments.length === 2 && segments[0] === 'notifications') {
    const notificationId = decodeRouteUuid(segments[1]);
    return notificationId === null ? null : { screen: 'notification', notificationId };
  }

  if (segments.length === 2 && segments[0] === 'invoices') {
    const invoiceId = decodeRouteUuid(segments[1]);
    return invoiceId === null ? null : { screen: 'invoice', invoiceId };
  }

  if (segments.length === 3 && segments[0] === 'inventory') {
    const id = decodeRouteUuid(segments[2]);
    if (id === null) return null;
    if (segments[1] === 'item') return { screen: 'item', itemId: id };
    if (segments[1] === 'room') return { screen: 'room', roomId: id };
    return null;
  }

  if (segments.length === 4 && segments[0] === 'inventory' && segments[1] === 'review') {
    const source = segments[2];
    const reviewId = decodeRouteUuid(segments[3]);
    if (!isReviewSource(source) || reviewId === null) return null;
    return { screen: 'review', source, reviewId };
  }

  return null;
}

function parseTrackDestination(searchParams: URLSearchParams): LandedMobileDestination | null {
  const keys = [...searchParams.keys()];
  if (keys.some((key) => key !== 'tab') || searchParams.getAll('tab').length > 1) return null;
  const filter = searchParams.get('tab') ?? 'inventory';
  if (filter !== 'inventory' && filter !== 'needs_review' && filter !== 'rooms') return null;
  return { screen: 'track', filter };
}

function hasNoSearchParams(searchParams: URLSearchParams): boolean {
  return searchParams.size === 0;
}

function decodeRouteUuid(value: string | undefined): string | null {
  if (value === undefined || /%(?:2f|5c)/i.test(value)) return null;
  try {
    return parseRouteUuid(decodeURIComponent(value));
  } catch {
    return null;
  }
}

function isReviewSource(value: string | undefined): value is MobileReviewSource {
  return value !== undefined && reviewSources.has(value as MobileReviewSource);
}
