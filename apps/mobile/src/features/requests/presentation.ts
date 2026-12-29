import type { MobileRequest, MobileRequestStatus } from '@procuremate/shared-types';

import type { StatusKind } from '../../theme/tokens';

export type RequestListStatus = 'all' | 'open' | 'complete';

export function requestStatusPresentation(status: MobileRequestStatus): {
  kind: StatusKind;
  label: string;
} {
  switch (status) {
    case 'requested':
      return { kind: 'review', label: 'Requested' };
    case 'approved':
      return { kind: 'healthy', label: 'Approved' };
    case 'in_transit':
      return { kind: 'review', label: 'In transit' };
    case 'received':
      return { kind: 'healthy', label: 'Received' };
    case 'denied':
      return { kind: 'critical', label: 'Denied' };
    case 'cancelled':
      return { kind: 'neutral', label: 'Cancelled' };
  }
}

export function filterRequests(
  requests: readonly MobileRequest[],
  query: string,
  status: RequestListStatus,
): MobileRequest[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return requests.filter((request) => {
    if (status === 'open' && !isOpenRequest(request.status)) return false;
    if (status === 'complete' && isOpenRequest(request.status)) return false;
    if (normalizedQuery.length === 0) return true;
    return [request.productName, request.destination, request.requestedBy].some((value) =>
      value.toLocaleLowerCase().includes(normalizedQuery),
    );
  });
}

export function isRequestListStatus(value: unknown): value is RequestListStatus {
  return value === 'all' || value === 'open' || value === 'complete';
}

export function requestProgressCopy(request: MobileRequest): string {
  switch (request.status) {
    case 'requested':
      if (request.coverage === null) return 'Waiting for a stock decision.';
      if (request.coverage.shortfall > 0) {
        return `${request.coverage.shortfall} short. Buying may be required.`;
      }
      return `${request.coverage.available} available to cover this request.`;
    case 'approved':
      return 'Approved and waiting to be sent.';
    case 'in_transit':
      return 'On the way to the destination room.';
    case 'received':
      return request.receivedQuantity === null
        ? 'The destination confirmed receipt.'
        : `${request.receivedQuantity} received at the destination.`;
    case 'denied':
      return request.denialReason ?? 'This request was declined.';
    case 'cancelled':
      return 'This request was cancelled.';
  }
}

export function formatRequestDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

function isOpenRequest(status: MobileRequestStatus): boolean {
  return status === 'requested' || status === 'approved' || status === 'in_transit';
}
