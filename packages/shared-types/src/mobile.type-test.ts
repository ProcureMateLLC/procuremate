import type {
  MobileActions,
  MobileBootstrap,
  MobileCapabilities,
  MobileInvoiceDetail,
  MobileInvoicesPage,
  MobileHomeRoom,
  MobileLocationsResponse,
  MobileInventoryItem,
  MobileDestination,
  MobileNotificationSummary,
  MobileNotificationReadReceipt,
  MobileOnboardingStatus,
  MobileOrderStatus,
  MobileReviewChange,
  MobileReviewDecision,
  MobileReviewDecisionReceipt,
  MobileReviewItem,
  MobileReviewPage,
  MobileReviewSource,
  MobileInventoryReviewFilter,
  MobileScanAnalysis,
  MobileRecommendationApprovalReceipt,
  MobileRecommendationDismissalReceipt,
  MobileRecommendationPurchaseReceipt,
  MobileReceivingDetail,
  MobileRecountPlan,
  MobileRecountRoom,
  MobileCamera,
  MobileCameraStatus,
  MobileToday,
  MobileTodayCard,
  MobileItemCreateLine,
  MobileItemCreateResult,
  MobileTransferReceipt,
  MobileUploadTicket,
} from './mobile';
import { MOBILE_API_VERSION_HEADER } from './mobile';

const mobileApiVersionHeader: typeof MOBILE_API_VERSION_HEADER = 'X-ProcureMate-Mobile-Version';
const destination: MobileDestination = { screen: 'track', filter: 'needs_review' };
const destinationUuid = '11111111-1111-4111-8111-111111111111';
const futureDestinations = [
  { screen: 'argus' },
  { screen: 'requests' },
  { screen: 'request', requestId: destinationUuid },
  { screen: 'receiving' },
  { screen: 'receiving-detail', receivingId: destinationUuid },
  { screen: 'notifications' },
  { screen: 'notification', notificationId: destinationUuid },
  { screen: 'profile' },
  { screen: 'settings' },
  { screen: 'invoices' },
  { screen: 'invoice', invoiceId: destinationUuid },
  { screen: 'recount' },
] as const satisfies readonly MobileDestination[];
// @ts-expect-error list destinations never accept a detail identifier
const invalidRequestsList: MobileDestination = { screen: 'requests', requestId: destinationUuid };
// @ts-expect-error detail destinations require an identifier
const invalidRequestDetail: MobileDestination = { screen: 'request' };
const invalidReceivingList: MobileDestination = {
  screen: 'receiving',
  // @ts-expect-error receiving list and detail are different discriminants
  receivingId: destinationUuid,
};
const invalidNotificationsList: MobileDestination = {
  screen: 'notifications',
  // @ts-expect-error notification list destinations never accept a detail identifier
  notificationId: destinationUuid,
};
// @ts-expect-error notification detail destinations require an identifier
const invalidNotificationDetail: MobileDestination = { screen: 'notification' };
// @ts-expect-error invoice list destinations never accept a detail identifier
const invalidInvoicesList: MobileDestination = { screen: 'invoices', invoiceId: destinationUuid };
// @ts-expect-error invoice detail requires an identifier
const invalidInvoiceDetail: MobileDestination = { screen: 'invoice' };
// @ts-expect-error a room-scoped recount is a route param on the phone, never a destination field
const invalidRecountDestination: MobileDestination = { screen: 'recount', roomId: destinationUuid };
const reviewSource: MobileReviewSource = 'inference_result';
const reviewFilter: MobileInventoryReviewFilter = 'needs_review';
const card: MobileTodayCard = {
  id: 'review',
  kind: 'review',
  title: '2 detections need review',
  detail: 'Check these before counts change.',
  count: 2,
  tone: 'warn',
  destination,
};
const recountCard: MobileTodayCard = {
  id: 'recount',
  kind: 'recount',
  title: '1 room needs a count',
  detail: 'Confirm what is on the shelves before it drifts.',
  count: 1,
  tone: 'neutral',
  destination: { screen: 'recount' },
};
const today: MobileToday = {
  generatedAt: '2026-07-28T12:00:00.000Z',
  cards: [card, recountCard],
  rooms: [],
};
const recountRoom: MobileRecountRoom = {
  id: '44444444-4444-4444-8444-444444444444',
  name: 'Supply',
  buildingName: 'Main',
  itemCount: 12,
  lastCountedAt: '2026-08-30T09:00:00.000Z',
  freshness: { tier: 'fresh', label: 'Counted 3 days ago', sublabel: 'Last count matched' },
  suggested: false,
};
const neverCountedRoom: MobileRecountRoom = {
  ...recountRoom,
  id: '55555555-5555-4555-8555-555555555555',
  lastCountedAt: null,
  freshness: { tier: 'never', label: 'Never counted', sublabel: null },
  suggested: true,
};
const recountPlan: MobileRecountPlan = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  rooms: [neverCountedRoom, recountRoom],
};
const watchedCamera: MobileCamera = {
  id: '66666666-6666-4666-8666-666666666666',
  label: 'Supply shelf',
  roomId: '44444444-4444-4444-8444-444444444444',
  roomName: 'Supply',
  state: 'monitoring',
  pill: { label: 'Watching · last event 2m ago', tone: 'is-pos' },
  lastSeenAt: '2026-09-02T11:59:00.000Z',
  latestEventAt: '2026-09-02T11:58:00.000Z',
  pendingReviewCount: 2,
  unrecognizedCount: 0,
  lastError: null,
};
const quietCamera: MobileCamera = {
  ...watchedCamera,
  id: '77777777-7777-4777-8777-777777777777',
  roomId: null,
  roomName: null,
  state: 'needs_setup',
  pill: { label: 'Needs setup', tone: 'is-warn' },
  latestEventAt: null,
  pendingReviewCount: 0,
};
// @ts-expect-error a camera never carries how it is reached
const leakyCamera: MobileCamera = { ...watchedCamera, connectionType: 'rtsp' };
const cameraStatus: MobileCameraStatus = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  helper: {
    state: 'online',
    tone: 'is-pos',
    label: 'Online',
    title: 'Camera runtime is online',
    description: '1 of 2 cameras is actively watching.',
    version: '0.2.0',
    lastSeenAt: '2026-09-02T11:59:30.000Z',
  },
  cameras: [watchedCamera, quietCamera],
  coverage: { watching: 1, attention: 1, total: 2 },
  totalPendingReviews: 2,
  inferenceDisabled: false,
};
// The runtime line is withheld, not blanked, when the web hides its card.
const gatedCameraStatus: MobileCameraStatus = { ...cameraStatus, helper: null };
const homeRoom: MobileHomeRoom = {
  id: '44444444-4444-4444-8444-444444444444',
  name: 'Supply',
  buildingName: 'Main',
  criticalCount: 1,
  attentionCount: 2,
};
const notificationSummary: MobileNotificationSummary = {
  unreadCount: 3,
};
const orderStatus: MobileOrderStatus = 'awaiting_receipt';
const actions: MobileActions = {
  buys: [
    {
      id: 'building-1:canonical-1',
      canonicalItemId: 'canonical-1',
      inventoryItemId: 'item-1',
      recommendationId: 'recommendation-1',
      productName: 'Gloves',
      buildingName: 'Main',
      onHand: 2,
      par: 8,
      buyQuantity: 6,
      urgency: 'critical',
      offer: {
        vendorName: 'Supply Co',
        unitPrice: 4,
        landedCost: 4.5,
        estimatedAnnualSavings: 120,
        sourceUrl: 'https://supplier.example/gloves',
      },
      allowedActions: ['approve', 'dismiss'],
    },
  ],
  moves: [],
  orders: [
    {
      id: 'order-1',
      productName: 'Gloves',
      vendorName: 'Supply Co',
      status: orderStatus,
      expectedQuantity: 12,
      receivedQuantity: null,
      updatedAt: '2026-07-29T12:00:00.000Z',
      allowedActions: [],
    },
  ],
};
const bootstrap: MobileBootstrap = {
  apiVersion: 2,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: {
    id: 'org-1',
    name: 'Harbor',
    vertical: 'homeless_shelter',
  },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-28T12:00:00.000Z',
};
const capabilities: MobileCapabilities = {
  review_decision: false,
  atomic_scan_commit: false,
  atomic_receiving: false,
  push_ios: false,
  request_actions: false,
  internal_transfer: false,
  web_handoff: false,
  invoice_approval: false,
  onboarding_capture: false,
  item_edit: false,
};
const itemCreateLine: MobileItemCreateLine = { display_name: 'Canned soup', quantity: 12 };
const itemCreateResult: MobileItemCreateResult = {
  lines_applied: 1,
  item_ids: [destinationUuid],
};
void itemCreateLine;
void itemCreateResult;
const transferReceipt: MobileTransferReceipt = {
  moved: 2,
  to_location_id: destinationUuid,
  dest_item_id: destinationUuid,
  transfer_id: destinationUuid,
  replayed: false,
};
const recommendationApprovalReceipt: MobileRecommendationApprovalReceipt = {
  accepted: true,
};
const recommendationDismissalReceipt: MobileRecommendationDismissalReceipt = {
  dismissed: true,
};
const recommendationPurchaseReceipt: MobileRecommendationPurchaseReceipt = {
  purchased: true,
};
const receivingDeliveryDetail: MobileReceivingDetail = {
  kind: 'delivery',
  delivery: {
    id: destinationUuid,
    inventoryItemId: destinationUuid,
    productName: 'Gloves',
    expectedQuantity: 12,
    category: 'PPE',
  },
};
const receivingStockDetail: MobileReceivingDetail = {
  kind: 'stock',
  stock: {
    id: destinationUuid,
    productName: 'Soap',
    quantityOnHand: 4,
    category: null,
    canPlace: true,
  },
  destinations: [],
  receivingRoom: { id: destinationUuid, name: 'Receiving' },
};
const invalidReceivingDetail: MobileReceivingDetail = {
  kind: 'delivery',
  delivery: receivingDeliveryDetail.delivery,
  // @ts-expect-error delivery variants cannot carry stock placement fields
  destinations: [],
};
const notificationReceipt: MobileNotificationReadReceipt = { updated: 1 };
const uploadTicket: MobileUploadTicket = {
  bucket: 'org-uploads',
  key: 'org-1/file',
  token: 'signed-token',
};
const invoicesPage: MobileInvoicesPage = {
  items: [
    {
      id: destinationUuid,
      vendorName: 'Supply Co',
      invoiceDate: '2026-07-30',
      totalAmount: 42.5,
      kind: 'invoice',
      ocrStatus: 'complete',
      reviewStatus: 'pending',
      paid: false,
      lineCount: 1,
      createdAt: '2026-07-30T12:00:00.000Z',
    },
  ],
  truncated: false,
};
const invoiceDetail: MobileInvoiceDetail = {
  invoice: invoicesPage.items[0]!,
  lines: [
    {
      description: 'Gloves',
      quantity: 2,
      unitPrice: 4.5,
      amount: 9,
      matched: false,
      canonicalItemId: null,
    },
  ],
  omittedLineCount: 0,
  extractedAt: '2026-07-30T12:00:00.000Z',
};
const onboardingStatus: MobileOnboardingStatus = {
  state: 'needs_onboarding',
  user: { id: 'user-1', email: 'alex@example.com' },
};
const inventoryItem: MobileInventoryItem = {
  id: '11111111-1111-4111-8111-111111111111',
  canonicalItemId: '22222222-2222-4222-8222-222222222222',
  displayName: 'Gloves',
  unit: 'box',
  category: 'PPE',
  brand: null,
  quantityOnHand: 4,
  par: 8,
  status: 'getting_low',
  verdict: 'move',
  building: { id: '33333333-3333-4333-8333-333333333333', name: 'Main' },
  room: { id: '44444444-4444-4444-8444-444444444444', name: 'Supply' },
  pendingReviewCount: 1,
  conflictOpenId: null,
  lastUpdatedAt: '2026-07-28T12:00:00.000Z',
};
const reviewChange: MobileReviewChange = {
  changeIndex: 0,
  kind: 'delta',
  inventoryItemId: '11111111-1111-4111-8111-111111111111',
  suggestedItemId: null,
  itemName: 'Gloves',
  quantity: -2,
  direction: 'remove',
  confidence: 0.78,
  ambiguous: false,
  willApply: true,
  needsItemChoice: false,
};
const reviewItem: MobileReviewItem = {
  id: '55555555-5555-4555-8555-555555555555',
  source: reviewSource,
  capturedAt: '2026-07-28T12:00:00.000Z',
  cameraLabel: 'Supply camera',
  roomId: '44444444-4444-4444-8444-444444444444',
  roomName: 'Supply',
  imageUrl: null,
  question: null,
  issues: [],
  changes: [reviewChange],
};
const reviewPage: MobileReviewPage = {
  items: [reviewItem],
  nextCursor: null,
  total: 1,
};
const reviewDecisionReject: MobileReviewDecision = { action: 'reject' };
const reviewDecisionApproveItems: MobileReviewDecision = {
  action: 'approve_items',
  items: [
    { source_index: 0, inventory_item_id: '11111111-1111-4111-8111-111111111111', quantity: 2 },
  ],
};
const reviewDecisionApprove: MobileReviewDecision = {
  action: 'approve',
  detections: [
    {
      inventory_item_id: '11111111-1111-4111-8111-111111111111',
      quantity: 2,
      confidence: 0.78,
      user_confirmed: true,
    },
  ],
};
const reviewDecisionReceipt: MobileReviewDecisionReceipt = { status: 'approved' };
const scanAnalysis: MobileScanAnalysis = {
  engine: 'roboflow',
  items: [
    {
      name: 'Gloves',
      quantity: null,
      unit: 'box',
      brand: null,
      codes: ['0123456789012'],
      countConfidence: 'low',
      suggestion: {
        id: 'item-1',
        name: 'Gloves',
        score: 0.92,
        via: 'code',
      },
    },
  ],
};
const locationsResponse: MobileLocationsResponse = {
  buildings: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Main',
      address: '123 Main Street',
      inventoryCount: 3,
      criticalCount: 1,
      moveCount: 1,
      lowCount: 0,
      attentionCount: 2,
      rooms: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          name: 'Supply',
          buildingId: '33333333-3333-4333-8333-333333333333',
          reservedKind: null,
          canCapture: true,
          cameraLive: true,
          inventoryCount: 3,
          criticalCount: 1,
          moveCount: 1,
          lowCount: 0,
          attentionCount: 2,
        },
      ],
    },
  ],
};

void today;
void mobileApiVersionHeader;
void futureDestinations;
void invalidRequestsList;
void invalidRequestDetail;
void invalidReceivingList;
void invalidNotificationsList;
void invalidNotificationDetail;
void invalidInvoicesList;
void invalidInvoiceDetail;
void invalidRecountDestination;
void recountPlan;
void leakyCamera;
void cameraStatus;
void gatedCameraStatus;
void homeRoom;
void notificationSummary;
void actions;
void bootstrap;
void capabilities;
void transferReceipt;
void recommendationApprovalReceipt;
void recommendationDismissalReceipt;
void recommendationPurchaseReceipt;
void receivingDeliveryDetail;
void receivingStockDetail;
void invalidReceivingDetail;
void notificationReceipt;
void uploadTicket;
void invoicesPage;
void invoiceDetail;
void onboardingStatus;
void inventoryItem;
void reviewItem;
void reviewPage;
void reviewDecisionReject;
void reviewDecisionApproveItems;
void reviewDecisionApprove;
void reviewDecisionReceipt;
void scanAnalysis;
void locationsResponse;
void reviewFilter;
