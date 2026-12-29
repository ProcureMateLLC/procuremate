import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import { parFields } from '@/lib/buy/reorder-board-load';
import type { ComposeSource } from '@/components/requests/request-compose';
import { buildHubRun, groupHubRunByAsker, type HubRunGroup, type StockRequest } from './hub-run';
import type { UsualItem } from './usuals';

/**
 * Demo fixtures for `/requests?demo=1` (PM-340).
 *
 * The page reads real `stock_requests` rows, so on an org that hasn't been used yet it
 * ships honestly empty. That's the truth, but it makes the flow impossible to show. This
 * gives a way to SEE it populated — for a customer demo or for dogfooding — without
 * seeding rows or leaking into a real org's queue: it is gated on `?demo=1` and rendered
 * nowhere else.
 *
 * The hub run is built from raw asks and hub stock through the SAME `buildHubRun` /
 * `groupHubRunByAsker` the real page will call, so what you see is what the engine
 * produces — a covered ask, a short one that offers Buy instead, the in-flight
 * deduction — not a hand-drawn picture of it.
 */

const HUB_ROOM_ID = 'demo-hub';

/** A satellite ask, minus the timing that has to be relative to now. */
type DemoAsk = Omit<StockRequest, 'requestedAt'> & { hoursAgo: number };

function iso(hoursAgo: number): string {
  return new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
}

/** What the hub holds. Only hub rows matter to `buildHubRun`; siblings never lend. */
const hubStock: ProductRoomRecord[] = [
  stock('gloves', 'Nitrile gloves (M)', 12),
  stock('briefs', 'Adult briefs (L)', 3),
  stock('sanitizer', 'Hand sanitizer 500ml', 8),
  stock('wipes', 'Disinfectant wipes', 10),
  stock('towels', 'Bath towels', 0),
];

const asks: DemoAsk[] = [
  // Already answered yes and packed, not yet arrived — still spoken for, so it
  // draws wipes down from 10 to 6 before any open ask is offered a single box.
  ask('a-approved', 'wipes', 'Disinfectant wipes', 4, 'Willow House', 'Maria Alvarez', 6, {
    status: 'approved',
  }),
  // Willow — one the hub can cover, one it cannot (offers Buy instead).
  ask('a-gloves', 'gloves', 'Nitrile gloves (M)', 4, 'Willow House', 'Maria Alvarez', 5),
  ask('a-briefs', 'briefs', 'Adult briefs (L)', 6, 'Willow House', 'Maria Alvarez', 3),
  // Cedar — two coverable, one the hub simply doesn't stock.
  ask('a-sanitizer', 'sanitizer', 'Hand sanitizer 500ml', 2, 'Cedar House', 'Devon Clarke', 2),
  ask('a-wipes', 'wipes', 'Disinfectant wipes', 5, 'Cedar House', 'Priya Nair', 1.5),
  ask('a-towels', 'towels', 'Bath towels', 3, 'Cedar House', 'Priya Nair', 0.4),
];

/** Buildings you can ask on behalf of — the satellites. The hub (Central Supply) fulfils
 *  requests, so it is never a pickable source. */
const sources: ComposeSource[] = [
  { id: 'demo-willow', name: 'Willow House' },
  { id: 'demo-cedar', name: 'Cedar House' },
];

/** What this desk usually asks for, most-moved first, each pre-filled from history. */
const usuals: UsualItem[] = [
  usual('gloves', 'Nitrile gloves (M)', 4, 'usual', 5),
  usual('briefs', 'Adult briefs (L)', 6, 'usual', 3),
  usual('sanitizer', 'Hand sanitizer 500ml', 2, 'usual', 4),
  usual('wipes', 'Disinfectant wipes', 5, 'last', 1),
];

export function buildDemoRequests(): {
  groups: HubRunGroup[];
  usuals: UsualItem[];
  sources: ComposeSource[];
  defaultSourceId: string;
} {
  const requests: StockRequest[] = asks.map(({ hoursAgo, ...rest }) => ({
    ...rest,
    requestedAt: iso(hoursAgo),
  }));

  const run = buildHubRun({ hubRoomId: HUB_ROOM_ID, requests, records: hubStock });
  return {
    groups: groupHubRunByAsker(run),
    usuals,
    sources,
    defaultSourceId: 'demo-willow',
  };
}

function stock(productKey: string, productName: string, onhand: number): ProductRoomRecord {
  return {
    productKey,
    productName,
    itemId: `${HUB_ROOM_ID}-${productKey}`,
    roomId: HUB_ROOM_ID,
    roomName: 'Central Supply',
    buildingId: 'demo-bldg-hub',
    buildingName: 'Central Supply',
    onhand,
    // Demo stock carries no configured par; use the shared constructor so these
    // records satisfy the same contract as real ones.
    ...parFields(null),
  };
}

function ask(
  requestId: string,
  productKey: string,
  productName: string,
  quantity: number,
  building: string,
  requestedBy: string,
  hoursAgo: number,
  opts: { status?: StockRequest['status'] } = {},
): DemoAsk {
  const buildingId = `demo-${building.split(' ')[0]!.toLowerCase()}`;
  return {
    requestId,
    productKey,
    productName,
    quantity,
    toRoomId: `${buildingId}-closet`,
    toRoomName: 'Supply closet',
    toBuildingId: buildingId,
    toBuildingName: building,
    requestedBy,
    status: opts.status ?? 'requested',
    hoursAgo,
  };
}

function usual(
  productKey: string,
  productName: string,
  quantity: number,
  basis: 'usual' | 'last',
  samples: number,
): UsualItem {
  return { productKey, productName, suggested: { quantity, basis, samples } };
}
