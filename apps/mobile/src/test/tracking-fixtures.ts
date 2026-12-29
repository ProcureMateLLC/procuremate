import type {
  MobileBuilding,
  MobileInventoryItem,
  MobileInventoryPage,
  MobileLocationsResponse,
  MobileRecountPlan,
  MobileReviewItem,
  MobileReviewPage,
  MobileRoom,
} from '@procuremate/shared-types';

export const ids = {
  item: '11111111-1111-4111-8111-111111111111',
  canonical: '22222222-2222-4222-8222-222222222222',
  building: '33333333-3333-4333-8333-333333333333',
  room: '44444444-4444-4444-8444-444444444444',
  inference: '55555555-5555-4555-8555-555555555555',
  camera: '66666666-6666-4666-8666-666666666666',
  cameraEvent: '99999999-9999-4999-8999-999999999999',
  textResult: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
} as const;

export const moveInventoryItem: MobileInventoryItem = {
  id: ids.item,
  canonicalItemId: ids.canonical,
  displayName: 'Gloves',
  unit: 'box',
  category: 'PPE',
  brand: null,
  quantityOnHand: 4,
  par: 8,
  status: 'running_low',
  verdict: 'move',
  building: { id: ids.building, name: 'Main Building' },
  room: { id: ids.room, name: 'Supply' },
  pendingReviewCount: 1,
  conflictOpenId: null,
  lastUpdatedAt: '2026-07-31T12:00:00.000Z',
};

export const inventoryPage: MobileInventoryPage = {
  items: [moveInventoryItem],
  nextCursor: null,
  total: 1,
};

export const reviewItem: MobileReviewItem = {
  id: ids.inference,
  source: 'inference_result',
  capturedAt: '2026-07-31T12:00:00.000Z',
  cameraLabel: 'Supply camera',
  roomId: ids.room,
  roomName: 'Supply',
  imageUrl: null,
  question: null,
  issues: [],
  changes: [
    {
      changeIndex: 0,
      kind: 'delta',
      inventoryItemId: ids.item,
      suggestedItemId: null,
      itemName: 'Gloves',
      quantity: -2,
      direction: 'remove',
      confidence: 0.82,
      ambiguous: false,
      willApply: true,
      needsItemChoice: false,
    },
  ],
};

export const ambiguousReviewItem: MobileReviewItem = {
  ...reviewItem,
  changes: [
    {
      ...reviewItem.changes[0]!,
      inventoryItemId: null,
      ambiguous: true,
      willApply: false,
      needsItemChoice: true,
    },
  ],
};

/** A browser-webcam capture: a snapshot, one named detection, approved as a whole record. */
export const webcamReviewItem: MobileReviewItem = {
  id: ids.cameraEvent,
  source: 'camera_event',
  capturedAt: '2026-07-31T11:30:00.000Z',
  cameraLabel: 'Front desk webcam',
  roomId: ids.room,
  roomName: 'Supply',
  imageUrl: 'https://example.com/snapshot.jpg',
  question: null,
  issues: [],
  changes: [
    {
      changeIndex: 0,
      kind: 'delta',
      inventoryItemId: ids.item,
      suggestedItemId: null,
      itemName: 'Gloves',
      quantity: 3,
      direction: 'add',
      confidence: 0.91,
      ambiguous: false,
      willApply: true,
      needsItemChoice: false,
    },
  ],
};

/** A text-v1 record: no photo, a question, and a synthetic change with no direction. */
export const questionReviewItem: MobileReviewItem = {
  id: ids.textResult,
  source: 'inference_result',
  capturedAt: '2026-07-31T11:00:00.000Z',
  cameraLabel: 'Supply camera',
  roomId: ids.room,
  roomName: 'Supply',
  imageUrl: null,
  question: '2 moved at Supply. What was it, and did it arrive or leave?',
  issues: [],
  changes: [
    {
      changeIndex: 0,
      kind: 'delta',
      inventoryItemId: null,
      suggestedItemId: null,
      itemName: 'Unidentified item',
      quantity: 2,
      direction: null,
      confidence: 0,
      ambiguous: false,
      willApply: false,
      needsItemChoice: true,
    },
  ],
};

export const reviewPage: MobileReviewPage = {
  items: [reviewItem],
  nextCursor: null,
  total: 1,
};

export const emptyRoom: MobileRoom = {
  id: '77777777-7777-4777-8777-777777777777',
  name: 'Empty Closet',
  buildingId: ids.building,
  reservedKind: null,
  canCapture: true,
  cameraLive: false,
  inventoryCount: 0,
  criticalCount: 0,
  moveCount: 0,
  lowCount: 0,
  attentionCount: 0,
};

export const stockedRoom: MobileRoom = {
  id: '88888888-8888-4888-8888-888888888888',
  name: 'Stocked Closet',
  buildingId: ids.building,
  reservedKind: null,
  canCapture: true,
  cameraLive: true,
  inventoryCount: 1,
  criticalCount: 0,
  moveCount: 0,
  lowCount: 0,
  attentionCount: 0,
};

export const attentionRoom: MobileRoom = {
  id: ids.room,
  name: 'Supply',
  buildingId: ids.building,
  reservedKind: null,
  canCapture: true,
  cameraLive: true,
  inventoryCount: 1,
  criticalCount: 0,
  moveCount: 1,
  lowCount: 0,
  attentionCount: 1,
};

const building: MobileBuilding = {
  id: ids.building,
  name: 'Main Building',
  address: null,
  inventoryCount: 2,
  criticalCount: 0,
  moveCount: 1,
  lowCount: 0,
  attentionCount: 1,
  rooms: [attentionRoom, emptyRoom, stockedRoom],
};

export const locationsResponse: MobileLocationsResponse = { buildings: [building] };

/**
 * The recount plan as the server orders it: never → stale → aging → fresh.
 * Supply has never been counted (suggested); the Stocked Closet was counted
 * this week and matched.
 */
export const recountPlan: MobileRecountPlan = {
  generatedAt: '2026-07-31T12:00:00.000Z',
  rooms: [
    {
      id: ids.room,
      name: 'Supply',
      buildingName: 'Main Building',
      itemCount: 1,
      lastCountedAt: null,
      freshness: { tier: 'never', label: 'Never counted', sublabel: null },
      suggested: true,
    },
    {
      id: stockedRoom.id,
      name: 'Stocked Closet',
      buildingName: 'Main Building',
      itemCount: 1,
      lastCountedAt: '2026-07-29T09:00:00.000Z',
      freshness: { tier: 'fresh', label: 'Counted 2 days ago', sublabel: 'Last count matched' },
      suggested: false,
    },
  ],
};
