import { describe, expect, it } from 'vitest';
import {
  buildMobileRequestDetail,
  buildMobileRequests,
  mobileRequestActions,
  type MobileTerminalRequest,
} from '../requests';

const requested = {
  source: 'request' as const,
  requestId: 'request-covered',
  productKey: 'soap',
  productName: 'Soap',
  fromItemId: 'item-1',
  toRoomId: 'room-1',
  toRoomName: 'Pantry',
  toBuildingName: 'Harbor',
  quantity: 4,
  requestedQuantity: 4,
  hubAvailable: 8,
  shortfall: 0,
  approvable: true,
  requestedBy: 'Alex Stone',
  requestedAt: '2026-07-29T12:00:00.000Z',
};

describe('buildMobileRequests', () => {
  it('preserves lifecycle and coverage while deriving only safe actions', () => {
    const result = buildMobileRequests({
      waiting: 2,
      requested: [
        requested,
        {
          ...requested,
          requestId: 'request-short',
          productName: 'Gloves',
          approvable: false,
          quantity: 0,
          hubAvailable: 1,
          shortfall: 3,
        },
        { ...requested, requestId: 'request-out-of-scope', productName: 'Masks' },
      ],
      pickGroups: [
        {
          toRoomId: 'room-1',
          roomName: 'Pantry',
          buildingName: 'Harbor',
          toSend: 1,
          lines: [
            {
              requestId: 'request-approved',
              productName: 'Wipes',
              quantity: 3,
              requestedBy: 'Alex Stone',
              status: 'approved',
              requestedAt: '2026-07-29T13:00:00.000Z',
            },
            {
              requestId: 'request-transit',
              productName: 'Towels',
              quantity: 2,
              requestedBy: 'Alex Stone',
              status: 'in_transit',
              requestedAt: '2026-07-29T14:00:00.000Z',
            },
          ],
        },
      ],
      terminal: [
        {
          requestId: 'request-denied',
          productName: 'Cups',
          destination: 'Harbor · Pantry',
          requestedQuantity: 2,
          requestedBy: 'Alex Stone',
          requestedAt: '2026-07-28T12:00:00.000Z',
          status: 'denied',
          denialReason: 'Use the reusable cups.',
          receivedQuantity: null,
        } satisfies MobileTerminalRequest,
      ],
      actionableRequestIds: new Set([
        'request-covered',
        'request-short',
        'request-approved',
        'request-transit',
      ]),
      receivableRequestIds: new Set(['request-transit']),
      compose: { usuals: [], catalog: [], sources: [] },
    });

    expect(result.waiting).toBe(2);
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'request-covered',
          coverage: { available: 8, shortfall: 0 },
          allowedActions: ['approve', 'decline'],
        }),
        expect.objectContaining({
          id: 'request-short',
          coverage: { available: 1, shortfall: 3 },
          allowedActions: ['decline'],
        }),
        expect.objectContaining({
          id: 'request-out-of-scope',
          allowedActions: [],
        }),
        expect.objectContaining({
          id: 'request-approved',
          status: 'approved',
          allowedActions: ['send'],
        }),
        expect.objectContaining({
          id: 'request-transit',
          status: 'in_transit',
          allowedActions: ['receive'],
        }),
        expect.objectContaining({
          id: 'request-denied',
          denialReason: 'Use the reusable cups.',
          allowedActions: [],
        }),
      ]),
    );
  });

  it('reconciles concurrent lifecycle reads to one latest-state row per request', () => {
    const result = buildMobileRequests({
      waiting: 1,
      requested: [requested],
      pickGroups: [
        {
          toRoomId: 'room-1',
          roomName: 'Pantry',
          buildingName: 'Harbor',
          toSend: 1,
          lines: [
            {
              requestId: requested.requestId,
              productName: requested.productName,
              quantity: requested.quantity,
              requestedBy: requested.requestedBy,
              status: 'approved',
              requestedAt: requested.requestedAt,
            },
          ],
        },
      ],
      terminal: [],
      actionableRequestIds: new Set([requested.requestId]),
      receivableRequestIds: new Set(),
      compose: { usuals: [], catalog: [], sources: [] },
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ status: 'approved', allowedActions: ['send'] });
  });
});

describe('request detail projection', () => {
  it('matches lifecycle authority without treating recipient visibility as permission', () => {
    expect(
      mobileRequestActions({ authorized: false, approvable: true, status: 'requested' }),
    ).toEqual([]);
    expect(
      mobileRequestActions({ authorized: true, approvable: false, status: 'requested' }),
    ).toEqual(['decline']);
    expect(
      mobileRequestActions({ authorized: true, approvable: false, status: 'approved' }),
    ).toEqual(['send']);
    expect(
      mobileRequestActions({ authorized: true, approvable: false, status: 'in_transit' }),
    ).toEqual([]);
    expect(
      mobileRequestActions({
        authorized: false,
        approvable: false,
        receivable: true,
        status: 'in_transit',
      }),
    ).toEqual(['receive']);
  });

  it('builds one source-backed detail model for terminal and freeform requests', () => {
    expect(
      buildMobileRequestDetail({
        id: '11111111-1111-4111-8111-111111111111',
        productName: 'Reusable cups',
        requestedQuantity: 4,
        requestedBy: ' Alex Stone ',
        requestedAt: '2026-07-29T12:00:00.000Z',
        status: 'denied',
        coverage: null,
        authorized: true,
        approvable: false,
        denialReason: 'Use the clean stock first.',
        receivedQuantity: null,
        note: 'For the dining room',
        canonicalItemId: null,
        roomId: '22222222-2222-4222-8222-222222222222',
        roomName: 'Pantry',
        buildingId: '33333333-3333-4333-8333-333333333333',
        buildingName: 'Harbor',
        decidedAt: '2026-07-29T13:00:00.000Z',
        sentAt: null,
        receivedAt: null,
        receivable: false,
      }),
    ).toEqual({
      request: {
        id: '11111111-1111-4111-8111-111111111111',
        productName: 'Reusable cups',
        destination: 'Harbor · Pantry',
        requestedQuantity: 4,
        requestedBy: 'Alex Stone',
        requestedAt: '2026-07-29T12:00:00.000Z',
        status: 'denied',
        coverage: null,
        allowedActions: [],
        denialReason: 'Use the clean stock first.',
        receivedQuantity: null,
      },
      note: 'For the dining room',
      isFreeform: true,
      destination: {
        roomId: '22222222-2222-4222-8222-222222222222',
        roomName: 'Pantry',
        buildingId: '33333333-3333-4333-8333-333333333333',
        buildingName: 'Harbor',
      },
      lifecycle: {
        decidedAt: '2026-07-29T13:00:00.000Z',
        sentAt: null,
        receivedAt: null,
      },
    });
  });
});
