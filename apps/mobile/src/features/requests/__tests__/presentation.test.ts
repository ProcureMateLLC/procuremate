import type { MobileRequest, MobileRequestStatus } from '@procuremate/shared-types';

import { filterRequests, requestProgressCopy, requestStatusPresentation } from '../presentation';

const base: MobileRequest = {
  id: '11111111-1111-4111-8111-111111111111',
  productName: 'Gloves',
  destination: 'Harbor · Pantry',
  requestedQuantity: 4,
  requestedBy: 'Alex Stone',
  requestedAt: '2026-07-31T12:00:00.000Z',
  status: 'requested',
  coverage: { available: 8, shortfall: 0 },
  allowedActions: [],
  denialReason: null,
  receivedQuantity: null,
};

it.each([
  ['requested', 'Requested'],
  ['approved', 'Approved'],
  ['in_transit', 'In transit'],
  ['received', 'Received'],
  ['denied', 'Denied'],
  ['cancelled', 'Cancelled'],
] as const)('presents the %s lifecycle with a non-empty status and next step', (status, label) => {
  const request = { ...base, status } satisfies MobileRequest;

  expect(requestStatusPresentation(status).label).toBe(label);
  expect(requestProgressCopy(request).length).toBeGreaterThan(0);
});

it('filters open and complete lifecycle groups without inferring a new status', () => {
  const statuses: MobileRequestStatus[] = [
    'requested',
    'approved',
    'in_transit',
    'received',
    'denied',
    'cancelled',
  ];
  const requests = statuses.map((status, index) => ({
    ...base,
    id: `00000000-0000-4000-8000-00000000000${index}`,
    productName: `${status} item`,
    status,
  }));

  expect(filterRequests(requests, '', 'open').map((request) => request.status)).toEqual([
    'requested',
    'approved',
    'in_transit',
  ]);
  expect(filterRequests(requests, '', 'complete').map((request) => request.status)).toEqual([
    'received',
    'denied',
    'cancelled',
  ]);
});
