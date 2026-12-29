import type {
  MobileRequest,
  MobileRequestAction,
  MobileRequestDetail,
  MobileRequestsPage,
  MobileRequestStatus,
} from '@procuremate/shared-types';
import type { RequestComposeSeed } from '@/lib/requests/compose-load';
import type { HubRunRequestLine } from '@/lib/requests/hub-run';
import type { PickGroup } from '@/lib/requests/pick-list';

export interface MobileTerminalRequest {
  requestId: string;
  productName: string;
  destination: string;
  requestedQuantity: number;
  requestedBy: string;
  requestedAt: string;
  status: Extract<MobileRequestStatus, 'received' | 'denied' | 'cancelled'>;
  denialReason: string | null;
  receivedQuantity: number | null;
}

function destination(buildingName: string | null | undefined, roomName: string): string {
  return buildingName ? `${buildingName} · ${roomName}` : roomName;
}

export function mobileRequestActions(input: {
  authorized: boolean;
  approvable: boolean;
  receivable?: boolean;
  status: MobileRequestStatus;
}): MobileRequestAction[] {
  if (input.status === 'in_transit') return input.receivable ? ['receive'] : [];
  if (!input.authorized) return [];
  if (input.status === 'requested') {
    return [...(input.approvable ? (['approve'] as const) : []), 'decline'];
  }
  if (input.status === 'approved') return ['send'];
  return [];
}

export interface MobileRequestDetailFacts {
  id: string;
  productName: string;
  requestedQuantity: number;
  requestedBy: string | null;
  requestedAt: string;
  status: MobileRequestStatus;
  coverage: { available: number; shortfall: number } | null;
  authorized: boolean;
  approvable: boolean;
  denialReason: string | null;
  receivedQuantity: number | null;
  note: string | null;
  canonicalItemId: string | null;
  roomId: string;
  roomName: string;
  buildingId: string | null;
  buildingName: string | null;
  decidedAt: string | null;
  sentAt: string | null;
  receivedAt: string | null;
  receivable: boolean;
}

export function buildMobileRequestDetail(input: MobileRequestDetailFacts): MobileRequestDetail {
  const requestedBy = input.requestedBy?.trim();
  return {
    request: {
      id: input.id,
      productName: input.productName,
      destination: destination(input.buildingName, input.roomName),
      requestedQuantity: input.requestedQuantity,
      requestedBy: requestedBy?.length ? requestedBy : 'Someone',
      requestedAt: input.requestedAt,
      status: input.status,
      coverage: input.coverage,
      allowedActions: mobileRequestActions({
        authorized: input.authorized,
        approvable: input.approvable,
        receivable: input.receivable,
        status: input.status,
      }),
      denialReason: input.denialReason,
      receivedQuantity: input.receivedQuantity,
    },
    note: input.note,
    isFreeform: input.canonicalItemId === null,
    destination: {
      roomId: input.roomId,
      roomName: input.roomName,
      buildingId: input.buildingId,
      buildingName: input.buildingName,
    },
    lifecycle: {
      decidedAt: input.decidedAt,
      sentAt: input.sentAt,
      receivedAt: input.receivedAt,
    },
  };
}

function composeItem(item: RequestComposeSeed['catalog'][number]) {
  return {
    productKey: item.productKey,
    productName: item.productName,
    suggestedQuantity: item.suggested?.quantity ?? null,
  };
}

export function buildMobileRequests(input: {
  waiting: number;
  requested: HubRunRequestLine[];
  pickGroups: PickGroup[];
  terminal: MobileTerminalRequest[];
  actionableRequestIds: ReadonlySet<string>;
  receivableRequestIds: ReadonlySet<string>;
  compose: RequestComposeSeed;
}): MobileRequestsPage {
  const requested: MobileRequest[] = input.requested.map((line) => {
    const actionable = input.actionableRequestIds.has(line.requestId);
    return {
      id: line.requestId,
      productName: line.productName,
      destination: destination(line.toBuildingName, line.toRoomName),
      requestedQuantity: line.requestedQuantity,
      requestedBy: line.requestedBy,
      requestedAt: line.requestedAt,
      status: 'requested',
      coverage: { available: line.hubAvailable, shortfall: line.shortfall },
      allowedActions: mobileRequestActions({
        authorized: actionable,
        approvable: line.approvable,
        status: 'requested',
      }),
      denialReason: null,
      receivedQuantity: null,
    };
  });
  const picking: MobileRequest[] = input.pickGroups.flatMap((group) =>
    group.lines.map((line) => ({
      id: line.requestId,
      productName: line.productName,
      destination: destination(group.buildingName, group.roomName),
      requestedQuantity: line.quantity,
      requestedBy: line.requestedBy,
      requestedAt: line.requestedAt,
      status: line.status,
      coverage: null,
      allowedActions: mobileRequestActions({
        authorized: input.actionableRequestIds.has(line.requestId),
        approvable: false,
        receivable: input.receivableRequestIds.has(line.requestId),
        status: line.status,
      }),
      denialReason: null,
      receivedQuantity: null,
    })),
  );
  const terminal: MobileRequest[] = input.terminal.map((item) => ({
    id: item.requestId,
    productName: item.productName,
    destination: item.destination,
    requestedQuantity: item.requestedQuantity,
    requestedBy: item.requestedBy,
    requestedAt: item.requestedAt,
    status: item.status,
    coverage: null,
    allowedActions: [],
    denialReason: item.denialReason,
    receivedQuantity: item.receivedQuantity,
  }));
  const byId = new Map<string, MobileRequest>();
  for (const request of [...requested, ...picking, ...terminal]) byId.set(request.id, request);

  return {
    waiting: input.waiting,
    items: [...byId.values()],
    compose: {
      sources: input.compose.sources,
      defaultSourceId: input.compose.defaultSourceId ?? null,
      usuals: input.compose.usuals.map(composeItem),
      catalog: input.compose.catalog.map(composeItem),
    },
  };
}
