import type { UserRole } from './domain';
import type { Vertical } from './verticals';

/**
 * Bumped 1 → 2 with the Argus action envelope (2026-09-11): the phone parses the
 * proposal union with a `.strict()` schema, so a v1 build would fail on the new
 * `action` variant rather than ignore it. After this one bump, new actions ride
 * the envelope and need no further phone release.
 */
export const MOBILE_API_VERSION = 2 as const;
export const MOBILE_API_VERSION_HEADER = 'X-ProcureMate-Mobile-Version' as const;
export type MobileApiVersion = typeof MOBILE_API_VERSION;

export const MOBILE_WEB_DESTINATION_KEYS = [
  'settings-members',
  'settings-thresholds',
  'settings-vendors',
  'settings-billing',
  'camera',
  'settings-notifications',
  'locations',
  'inventory',
  'inventory-review',
] as const;

export type MobileWebDestination = (typeof MOBILE_WEB_DESTINATION_KEYS)[number];

export type MobileTrackFilter = 'inventory' | 'needs_review' | 'rooms';
export type MobileBuyFilter = 'buy' | 'move' | 'orders';
export type MobileReviewSource = 'camera_event' | 'inference_result';
export type MobileInventoryReviewFilter = 'needs_review' | 'conflict';

/**
 * The only navigation targets mobile data may name. Record identifiers are validated
 * when a URL is parsed; callers must not derive tenant scope from a destination.
 */
export type MobileDestination =
  | { screen: 'home' }
  | { screen: 'track'; filter: MobileTrackFilter }
  | { screen: 'scan' }
  | { screen: 'buy'; filter: MobileBuyFilter }
  | { screen: 'more' }
  | { screen: 'timeline' }
  | { screen: 'item'; itemId: string }
  | { screen: 'room'; roomId: string }
  | { screen: 'review'; source: MobileReviewSource; reviewId: string }
  | { screen: 'reports' }
  | { screen: 'report'; reportKey: MobileReportKey }
  | { screen: 'argus' }
  | { screen: 'requests' }
  | { screen: 'request'; requestId: string }
  | { screen: 'receiving' }
  | { screen: 'receiving-detail'; receivingId: string }
  | { screen: 'notifications' }
  | { screen: 'notification'; notificationId: string }
  | { screen: 'profile' }
  | { screen: 'settings' }
  | { screen: 'invoices' }
  | { screen: 'invoice'; invoiceId: string }
  /**
   * The handheld recount stepper (sub-project C). A room-scoped count is a
   * route param on the phone (`/track/recount?room=<id>`), never a field here.
   */
  | { screen: 'recount' };

/**
 * The Today card kinds. `recount` (sub-project C) is the calm nudge after the
 * urgent ones: "N rooms need a count", destination `{ screen: 'recount' }`.
 *
 * Installed-build note: the phone parses Today with a `.strict()` schema whose
 * card-kind enum is pinned to this union, so widening it is the same
 * installed-build risk `item_edit` accepted — any build that predates the new
 * kind fails to parse a Today response carrying it. No store build exists yet;
 * recorded in the parity ledger like before.
 */
export type MobileActionKind = 'review' | 'move' | 'request' | 'receiving' | 'buy' | 'recount';

export interface MobileTodayCard {
  id: MobileActionKind;
  kind: MobileActionKind;
  title: string;
  detail: string;
  count: number;
  tone: 'neutral' | 'warn' | 'err' | 'violet';
  destination: MobileDestination;
}

export interface MobileToday {
  generatedAt: string;
  cards: MobileTodayCard[];
  rooms: MobileHomeRoom[];
}

/** The notification data already included in the authenticated bootstrap response. */
export interface MobileNotificationSummary {
  unreadCount: number;
}

export type MobileNotificationKind =
  'request_asked' | 'request_answered' | 'low_stock' | 'needs_review' | 'camera_offline';

export type MobileNotificationAction =
  | { kind: 'native'; destination: MobileDestination }
  | { kind: 'web_handoff'; destination: 'camera' };

export interface MobileNotificationItem {
  id: string;
  kind: MobileNotificationKind;
  title: string;
  context: string | null;
  createdAt: string;
  readAt: string | null;
  action: MobileNotificationAction;
}

export type MobileNotificationFeedRow =
  | { type: 'item'; item: MobileNotificationItem }
  | {
      type: 'more';
      collapseKey: string;
      count: number;
      action: MobileNotificationAction;
    };

export interface MobileNotificationsPage {
  rows: MobileNotificationFeedRow[];
  unread: number;
  /** Actionable unread rows returned by the same snapshot as `unread`. */
  unreadIds: string[];
  nextCursor: { createdAt: string; id: string } | null;
}

export interface MobileNotificationDetail {
  item: MobileNotificationItem;
}

/** A compact room-health summary for the mobile Home surface. */
export interface MobileHomeRoom {
  id: string;
  name: string;
  buildingName: string;
  criticalCount: number;
  attentionCount: number;
}

export interface MobileBuyAction {
  id: string;
  canonicalItemId: string | null;
  inventoryItemId: string;
  recommendationId: string | null;
  productName: string;
  buildingName: string | null;
  onHand: number;
  par: number;
  buyQuantity: number;
  urgency: 'low' | 'medium' | 'high' | 'critical';
  offer: {
    vendorName: string;
    unitPrice: number;
    landedCost: number;
    estimatedAnnualSavings: number | null;
    sourceUrl: string | null;
  } | null;
  allowedActions: MobileRecommendationAction[];
}

export type MobileRecommendationAction = 'approve' | 'dismiss';

export interface MobileMoveAction {
  id: string;
  productName: string;
  buildingName: string | null;
  fromItemId: string;
  fromRoomName: string;
  toRoomId: string;
  toRoomName: string;
  quantity: number;
}

export interface MobileActions {
  buys: MobileBuyAction[];
  moves: MobileMoveAction[];
  orders: MobileOrder[];
}

export type MobileRequestStatus =
  'requested' | 'approved' | 'in_transit' | 'received' | 'denied' | 'cancelled';

export type MobileRequestAction = 'approve' | 'decline' | 'send' | 'receive';

export interface MobileRequest {
  id: string;
  productName: string;
  destination: string;
  requestedQuantity: number;
  requestedBy: string;
  requestedAt: string;
  status: MobileRequestStatus;
  coverage: { available: number; shortfall: number } | null;
  allowedActions: MobileRequestAction[];
  denialReason: string | null;
  receivedQuantity: number | null;
}

export interface MobileRequestComposeItem {
  productKey: string;
  productName: string;
  suggestedQuantity: number | null;
}

export interface MobileRequestCompose {
  sources: { id: string; name: string }[];
  defaultSourceId: string | null;
  usuals: MobileRequestComposeItem[];
  catalog: MobileRequestComposeItem[];
}

export interface MobileRequestsPage {
  waiting: number;
  items: MobileRequest[];
  compose: MobileRequestCompose;
}

export interface MobileRequestDetail {
  request: MobileRequest;
  note: string | null;
  isFreeform: boolean;
  destination: {
    roomId: string;
    roomName: string;
    buildingId: string | null;
    buildingName: string | null;
  };
  lifecycle: {
    decidedAt: string | null;
    sentAt: string | null;
    receivedAt: string | null;
  };
}

export interface MobileRequestBatchReceipt {
  action: 'approve' | 'send';
  requestId: string;
  applied: number;
  requested: number;
  failed: number;
}

export interface MobileRequestDeclineReceipt {
  action: 'decline';
  requestId: string;
  denied: true;
}

export interface MobileRequestReceiveReceipt {
  requestId: string;
  receivedQuantity: number;
  transferId: string | null;
}

export interface MobileRequestCreateInput {
  fromLocationId: string;
  items: {
    productKey?: string | null;
    productName?: string;
    quantity: number;
  }[];
  note?: string;
}

export interface MobileRequestCreateReceipt {
  requested: number;
  skipped: { productKey: string | null; productName?: string; reason: string }[];
  noteSaved?: boolean;
}

export interface MobileReceivingDelivery {
  id: string;
  /**
   * Always present: `recommendations.inventory_item_id` is NOT NULL, so an
   * awaiting-receipt order is never "unlinked". (Was nullable; the null branch
   * was unreachable and was removed 2026-09-01.)
   */
  inventoryItemId: string;
  productName: string;
  expectedQuantity: number | null;
  category: string | null;
}

export interface MobileReceivingStockItem {
  id: string;
  productName: string;
  quantityOnHand: number;
  category: string | null;
  canPlace: boolean;
}

export interface MobileReceivingDestination {
  id: string;
  roomName: string;
  buildingName: string;
}

export interface MobileReceivingPage {
  deliveries: MobileReceivingDelivery[];
  receivingStock: MobileReceivingStockItem[];
  destinations: MobileReceivingDestination[];
  receivingRoom: { id: string; name: string } | null;
}

export type MobileReceivingDetail =
  | {
      kind: 'delivery';
      delivery: MobileReceivingDelivery;
    }
  | {
      kind: 'stock';
      stock: MobileReceivingStockItem;
      destinations: MobileReceivingDestination[];
      receivingRoom: { id: string; name: string } | null;
    };

export type MobileReceivingLine =
  | {
      mode: 'existing';
      recommendation_id?: string;
      inventory_item_id: string;
      quantity: number;
      unit_price?: number | null;
    }
  | {
      mode: 'new';
      recommendation_id?: string;
      canonical_item_id?: string | null;
      display_name: string;
      zone_id?: string | null;
      quantity: number;
      unit_price?: number | null;
    };

/**
 * A type alias rather than an interface on purpose: this receipt is stored as
 * `jsonb` on the write ledger, and only object-literal types carry the implicit
 * index signature that makes them assignable to `Json`.
 */
export type MobileReceivingCheckInResult = {
  unmatched?: string[];
  lines_applied: number;
  received_matched?: number;
};

/**
 * The deep link a needs-review push carries — ONE string both sides agree on.
 * The server's APNs dispatch sends it verbatim and the client's URL allowlist
 * must resolve it (to the inventory list narrowed to items holding changes),
 * so each side's tests pin this constant instead of mocking the other half.
 */
export const MOBILE_NEEDS_REVIEW_URL = 'https://www.procuremateai.com/inventory?tab=needs_review';

/** One line of a room-scoped item create: what it is and how many are there. */
export type MobileItemCreateLine = {
  display_name: string;
  quantity: number;
};

/**
 * Receipt for a room-scoped item create (the handheld's add-item seam). Same
 * `jsonb`-on-the-ledger constraint as the check-in receipt above, so a type
 * alias rather than an interface. `item_ids` are the per-line inventory row
 * ids, in line order — a single-line add uses it to open the item it created.
 */
export type MobileItemCreateResult = {
  lines_applied: number;
  item_ids: string[];
};

export interface MobileTransferReceipt {
  moved: number;
  to_location_id: string;
  dest_item_id: string | null;
  transfer_id: string | null;
  /**
   * True when the request key had already been spent and this response is the
   * original receipt replayed. The handheld shows the move as done either way —
   * the distinction matters for the audit trail, not the person holding it.
   */
  replayed: boolean;
}

export interface MobileRecommendationApprovalReceipt {
  accepted: true;
}

export interface MobileRecommendationDismissalReceipt {
  dismissed: true;
}

export interface MobileRecommendationPurchaseReceipt {
  purchased: true;
}

export interface MobileNotificationReadReceipt {
  updated: number;
}

export interface MobileUploadTicket {
  bucket: string;
  key: string;
  token: string;
}

export type MobileInvoiceKind = 'invoice' | 'receipt';
export type MobileInvoiceOcrStatus = 'pending' | 'in_progress' | 'complete' | 'failed';
export type MobileInvoiceReviewStatus = 'pending' | 'approved' | 'rejected';

export interface MobileInvoiceSummary {
  id: string;
  vendorName: string;
  invoiceDate: string | null;
  totalAmount: number | null;
  kind: MobileInvoiceKind;
  ocrStatus: MobileInvoiceOcrStatus;
  reviewStatus: MobileInvoiceReviewStatus;
  paid: boolean;
  lineCount: number;
  createdAt: string;
}

export interface MobileInvoicesPage {
  items: MobileInvoiceSummary[];
  truncated: boolean;
}

export interface MobileInvoiceLine {
  description: string;
  quantity: number;
  unitPrice: number | null;
  amount: number | null;
}

export interface MobileInvoiceDetailLine extends MobileInvoiceLine {
  /** True when the strict matcher (the one stocking uses) resolves this description to a product. */
  matched: boolean;
  /** The canonical the matcher resolved, when matched. */
  canonicalItemId: string | null;
}

export interface MobileInvoiceDetail {
  invoice: MobileInvoiceSummary;
  lines: MobileInvoiceDetailLine[];
  omittedLineCount: number;
  extractedAt: string | null;
}

/**
 * What a natively captured invoice read back as, before anything is created.
 * Nothing here is an invoice yet — the person confirms it first.
 */
export interface MobileInvoiceExtraction {
  vendorName: string | null;
  invoiceDate: string | null;
  totalAmount: number | null;
  lineCount: number;
  /**
   * The lines themselves, carried so the handheld can file the invoice without a
   * second (paid) extraction of the same document.
   */
  lines: MobileInvoiceLine[];
  /** 0..1 from the extractor; low values mean a human should look. */
  confidence: number;
  /** False when the line items did not add up to the stated total. */
  reconciled: boolean;
  /** Storage path of the stored file, used to resume the review on the web. */
  filePath: string;
}

/**
 * What happened when a handheld filed an invoice.
 *
 * `approved` is false when one or more lines could not be matched to a product.
 * Approval is all-or-nothing by design — the shared engine stocks every line or
 * none — so `unmatched` names the lines a person has to map, and the invoice is
 * recorded and waiting rather than lost.
 */
export type MobileInvoiceFileResult = {
  invoiceId: string;
  approved: boolean;
  linesStocked: number;
  unmatched: string[];
};

/**
 * One line of an invoice as the person mapped it on the phone: either a product
 * they picked (`existing`) or one to create from the description (`new`).
 */
export type MobileInvoiceApproveLine =
  | { mode: 'existing'; inventory_item_id: string; quantity: number; unit_price?: number | null }
  | {
      mode: 'new';
      display_name: string;
      canonical_item_id?: string | null;
      quantity: number;
      unit_price?: number | null;
    };

/**
 * What happened when a handheld approved a recorded invoice.
 *
 * Stored as jsonb on the write ledger, so it stays an object literal type.
 * `approved` is false when a line could not be matched — approval is
 * all-or-nothing, so nothing was stocked and `unmatched` names what needs a
 * person.
 */
export type MobileInvoiceApproveResult = {
  approved: boolean;
  linesStocked: number;
  unmatched: string[];
};

/** What happened when a handheld rejected a recorded invoice. */
export type MobileInvoiceRejectResult = { id: string; reviewStatus: 'rejected' };

export type MobileTimelineDirection = 'in' | 'out' | 'moves' | 'all';
export type MobileTimelineSource = 'all' | 'camera' | 'manual' | 'deliveries';
export type MobileTimelineEventSource = 'camera' | 'manual' | 'delivery' | 'move' | 'other';
export type MobileTimelineEventKind =
  'received' | 'consumed' | 'adjusted' | 'waste' | 'sample' | 'moved' | 'rearranged';

export interface MobileTimelineChangeDetail {
  id: string;
  when: string;
  delta: number;
  before: number | null;
  after: number | null;
  source: string | null;
  note: string | null;
  actorId: string | null;
  who: string | null;
  undoOfChangeId: string | null;
  undoneByChangeId: string | null;
  undoable: boolean;
}

export interface MobileTimelineEventDetail {
  kind: 'change' | 'transfer' | 'camera_info';
  state: 'applied' | 'corrected' | 'correction' | 'count_unchanged';
  before: number | null;
  after: number | null;
  unit: string | null;
  itemId: string | null;
  roomId: string | null;
  fromRoomId: string | null;
  toRoomId: string | null;
  actorId: string | null;
  note: string | null;
  rawChangeIds: string[];
  undoOfChangeId: string | null;
  undoneByChangeId: string | null;
  /** Grouped events expose individual child actions, never a partial group undo. */
  undoable: boolean;
  children: MobileTimelineChangeDetail[];
}

export interface MobileTimelineEvent {
  id: string;
  when: string;
  event: MobileTimelineEventKind;
  source: MobileTimelineEventSource;
  item: string;
  quantity: number;
  delta: number | null;
  room: string | null;
  fromRoom: string | null;
  toRoom: string | null;
  who: string | null;
  count: number;
  /** Requested with details=1; absent when served by an older server. */
  detail?: MobileTimelineEventDetail;
}

export interface MobileTimelinePage {
  events: MobileTimelineEvent[];
  matchedRoom: string | null;
  matchedPerson: string | null;
  availableRooms: string[];
  availablePeople: string[];
  truncated: boolean;
}

export type MobileReportKey = 'usage' | 'savings' | 'spend' | 'suppliers';
export type MobileReportDeltaTone = 'positive' | 'warning' | 'aqua' | 'violet' | 'neutral';

export interface MobileReportCard {
  key: MobileReportKey;
  title: string;
  metric: string;
  unit: string | null;
  series: number[];
  seriesKind: 'line' | 'bar' | 'area';
  trend: 'up' | 'down' | 'flat';
  deltaLabel: string | null;
  deltaTone: MobileReportDeltaTone;
  takeaway: string;
  accent: 'aqua' | 'teal' | 'violet';
}

export interface MobileReportsPage {
  summary: string;
  cards: MobileReportCard[];
  /** One or more bounded source streams exceeded the reporting read limit. */
  truncated: boolean;
}

export type MobileOrderStatus =
  'accepted' | 'purchased' | 'awaiting_receipt' | 'received' | 'reconciled';
export type MobileOrderAction = 'mark-purchased';

export interface MobileOrder {
  id: string;
  productName: string;
  vendorName: string | null;
  status: MobileOrderStatus;
  expectedQuantity: number | null;
  receivedQuantity: number | null;
  updatedAt: string;
  allowedActions: MobileOrderAction[];
}

// Restock on the handheld (PM-537, PM-538, PM-539, PM-540, PM-541). Installed
// builds parse every existing payload with `.strict()` schemas, so each of these
// is the whole body of a NEW route — never a field added to an existing payload
// — and none needs a capability key or a MOBILE_API_VERSION bump. Every route
// answers 403 `restock_unavailable` outside the Restock preview. Words, dates
// and money are worked out on the server, so the phone shows what the web shows.

/** GET /api/mobile/buy/shopping — the Buy landing's "Buy again" and "Deals". */
export interface MobileShopping {
  /** Most recently ordered first. */
  buyAgain: MobileBuyAgainLine[];
  /** Groups with no items are left out. */
  deals: MobileDealGroup[];
}

export interface MobileBuyAgainLine {
  inventoryItemId: string;
  productName: string;
  vendorName: string | null;
  /** "Ordered 5 times · last in March". */
  reason: string;
  /** Unit price paid last time, in dollars. */
  unitPrice: number;
}

export interface MobileDealGroup {
  title: string;
  blurb: string;
  items: MobileDealItem[];
}

export interface MobileDealItem {
  inventoryItemId: string;
  productName: string;
  /** Why this is a deal, with its anchor ("You usually pay $4, lowest since March"). */
  reason: string;
  /** Landed unit price, in dollars. */
  currentPrice: number | null;
  /** "Price from 3 days ago" / "Price from Aug 24"; null when the price has no date. */
  priceDateLabel: string | null;
}

/**
 * GET /api/mobile/inventory/[id]/buying — the buying half of the item detail.
 * 404 `not_found` for an unknown item.
 */
export interface MobileItemBuying {
  /** Null below two recorded prices (the web card's rule). */
  price: MobilePriceSummary | null;
  /**
   * Buy-now-or-wait advice; null below two recorded prices (the web card's
   * rule) or without enough data.
   */
  timing: { headline: string; detail: string } | null;
  /** Null when there is no plan for this item (an internal move fixes it). */
  reorderBy: MobileReorderBy | null;
  stores: MobileWatchedStores;
}

export interface MobilePriceSummary {
  /** Latest landed price per unit, in dollars. */
  current: number;
  /**
   * When that price was found ("Price from 3 days ago"). Never "checked": this
   * summary does not know how the store's last check went.
   */
  priceDateLabel: string | null;
  /** "12.5% below usual" / "3% above usual" / "at the usual price"; null without a baseline. */
  vsUsualLabel: string | null;
  /** Recorded prices the numbers rest on. */
  sampleSize: number;
}

/** When to reorder, in words (PM-539's describeReorderBy, in the item's unit). */
export interface MobileReorderBy {
  /** "Order in 5 days" / "Not enough usage history yet". */
  headline: string;
  /** One line for a card; null without a date. */
  summary: string | null;
  detail: string;
  /** "Why this date?": the evidence, label and value. */
  rows: { label: string; value: string }[];
  footnote: string | null;
  nextAction: { kind: 'set_target' | 'check_prices'; label: string } | null;
}

/** One store's current price for the product, across every room that stocks it. */
export interface MobileWatchedStore {
  vendorId: string;
  vendorName: string;
  /** Per unit, in dollars. */
  unitPrice: number;
  packSize: number;
  /** Delivery for one pack, in dollars; 0 when free. */
  shipping: number;
  /** One pack delivered, in dollars: unitPrice × packSize + shipping. */
  packTotal: number;
  watching: boolean;
  /** "Checked 3 days ago" / "Last attempt failed · price is 4 days old", and why. */
  freshness: { label: string; detail: string | null; failed: boolean };
}

export interface MobileWatchedStores {
  /** Cheapest delivered unit first. */
  stores: MobileWatchedStore[];
  /**
   * Watched stores with no linked price to show. A save must send these back
   * unchanged, or it switches them off.
   */
  hiddenWatchedVendorIds: string[];
  /** The viewer may change the watched set (owner/manager with the vendor capability). */
  canWatch: boolean;
  /** "Watched stores are checked about once a week." */
  scheduleLine: string;
  /** What one check costs, from this workspace's measured checks. */
  costLine: string;
}

/**
 * PUT /api/mobile/inventory/[id]/watch — the WHOLE watched set for the product
 * (at most 20 ids), never a toggle, so a replay cannot flip a watch. 403
 * `capability` for staff and for anyone without the vendor capability.
 */
export interface MobileWatchInput {
  vendorIds: string[];
}

export interface MobileWatchReceipt {
  /** The watched set the server now holds. */
  watchedVendorIds: string[];
}

/**
 * GET /api/mobile/inventory/[id]/offers — Compare stores (PM-538). May wait up
 * to ~15 s for a live store price. 404 `not_found` for an unknown item.
 */
export interface MobileStoreComparison {
  productName: string;
  /**
   * The item already has an order on the way (the web Buy board's rule): offer
   * no cart line — "This item is already on the way."
   */
  onTheWay: boolean;
  /** Best first: in-time offers by delivered unit price, then too late, then unavailable. */
  offers: MobileStoreOffer[];
  /** Sentences shown under the list. */
  notes: string[];
}

export interface MobileStoreOffer {
  vendorId: string;
  vendorName: string;
  packSize: number;
  /** One pack delivered, before tax, in integer cents — what the cart multiplies. */
  packPriceCents: number;
  /** Delivery and arrival for a live price; the price's date for a saved one. */
  meta: string | null;
  /** "Best total price". */
  best: boolean;
  /** Arrives after the item is expected to run out. */
  tooLate: boolean;
  /** The store's own word; null = not checked. False = "Not available now". */
  available: boolean | null;
  /**
   * The cart can order this listing: a connected store the rail supports, a
   * vendor needing no verification, a safe product URL. Add a cart line only
   * when this is true AND `available !== false`; otherwise "Buy at {store}".
   */
  orderable: boolean;
  retailer: string | null;
  retailerLabel: string | null;
  /** http(s) only. */
  productUrl: string | null;
  /** Packs covering this building's shortfall at this store's pack size; 1 without one. */
  suggestedPacks: number;
}

/** GET /api/mobile/ordering/context — what checkout needs before anything is sent. */
export interface MobileOrderingContext {
  /** False when ordering is not set up; every list is then empty. */
  open: boolean;
  /** Orders go to the store's sandbox, not a real purchase. */
  testMode: boolean;
  /** Every building; `address` is null until its delivery address is complete. */
  buildings: { locationId: string; name: string; address: string | null }[];
  /** Connected stores the cart can order from. */
  stores: { retailer: string; label: string }[];
}

/**
 * POST /api/mobile/ordering/orders body: ONE store's lines. A retry must re-send
 * the identical body — the same lines, prices and building give the same
 * idempotency key, so a retry can never order twice. Nothing was sent on any
 * refusal: 409 `already_on_the_way` names the items already on the way (a retry
 * of an order the store already has is let through); 409 `provider_rejected`
 * gives the store's reason; 503 `not_configured` when ordering is not set up or
 * the store refused our credentials.
 */
export interface MobilePlaceOrderInput {
  locationId: string;
  /** computeMaxPriceCents(lines, 0): the exact total before tax, in cents. */
  approvedTotalCents: number;
  /** 1–50 lines. */
  lines: MobilePlaceOrderLine[];
}

export interface MobilePlaceOrderLine {
  recommendationId: null;
  inventoryItemId: string;
  productUrl: string;
  /** Packs, 1–100. */
  quantity: number;
  vendorId: string;
  packSize: number;
  /** One pack, in dollars: packPriceCents / 100. */
  unitPriceDollars: number;
}

export type MobileRetailerOrderStatus = 'pending' | 'placing' | 'placed' | 'failed' | 'cancelled';

/** POST /api/mobile/ordering/orders response. */
export interface MobilePlacedOrder {
  status: MobileRetailerOrderStatus;
  /** This exact order was already placed today; nothing new was charged. */
  alreadyPlaced: boolean;
}

/**
 * GET /api/mobile/ordering/orders — orders sent to a store in the last 30 days
 * that the store has not confirmed (no store order number yet). Confirmed ones
 * are in the existing Orders list, so nothing appears twice; one the store
 * refused outright is left out, as checkout already said it was not placed.
 */
export interface MobileRetailerOrders {
  /** Newest first, at most 20. */
  orders: MobileRetailerOrder[];
}

export interface MobileRetailerOrder {
  id: string;
  storeLabel: string;
  /**
   * `not_confirmed`: the attempt failed without a definite store refusal, was
   * cancelled, or has waited longer than any request can still be placing it.
   */
  state: 'awaiting_confirmation' | 'not_confirmed';
  requestedAt: string;
  maxPriceCents: number;
  lines: { productName: string; packs: number; packSize: number }[];
}

/**
 * POST /api/buy/product-search, body `{ q }` (3–120 characters). A shared web
 * route: a request carrying the mobile version header must match it (409
 * `mobile_version`). Owners and managers only; each search spends AI credit.
 */
export interface MobileStoreSearch {
  query: string;
  searchedRetailers: number;
  offers: MobileStoreSearchOffer[];
}

export interface MobileStoreSearchOffer {
  retailer: string;
  retailerLabel: string;
  title: string;
  brand: string | null;
  imageUrl: string | null;
  /** What one purchase of the listing costs, in dollars: the store's own price. */
  packPrice: number;
  /** Per single unit, in dollars (rounded to the cent, for ranking). */
  unitPrice: number;
  /** Units in the listing when its title says so; null otherwise. */
  packSize: number | null;
  shipping: number | null;
  productUrl: string;
}

export const MOBILE_CAPABILITIES = [
  'review_decision',
  'atomic_scan_commit',
  'atomic_receiving',
  'push_ios',
  'request_actions',
  'internal_transfer',
  'web_handoff',
  'invoice_approval',
  'onboarding_capture',
  'item_edit',
] as const;

export type MobileCapability = (typeof MOBILE_CAPABILITIES)[number];

export type MobileCapabilities = Readonly<Record<MobileCapability, boolean>>;

interface MobileBootstrapBase {
  apiVersion: MobileApiVersion;
  user: { id: string; email: string; displayName?: string };
  capabilities: MobileCapabilities;
  unreadNotifications: number;
  serverTime: string;
}

export type MobileBootstrap = MobileBootstrapBase &
  (
    | {
        organization: { id: string; name: string; vertical: Vertical };
        role: UserRole;
        onboarding: { state: 'ready'; organizationId: string };
      }
    | {
        organization: null;
        role: null;
        onboarding: {
          state: 'needs_onboarding';
          user: { id: string; email: string; displayName?: string };
        };
      }
  );

export type MobileOnboardingStatus =
  | { state: 'needs_onboarding'; user: { id: string; email: string } }
  | { state: 'ready'; organizationId: string };

export type MobileItemStatus = 'running_low' | 'getting_low' | 'plenty' | 'overstocked' | 'help_me';
export type MobileItemVerdict = 'restock' | 'move' | 'ok';

export interface MobileInventoryItem {
  id: string;
  canonicalItemId: string | null;
  displayName: string;
  unit: string | null;
  category: string | null;
  brand: string | null;
  quantityOnHand: number;
  par: number | null;
  status: MobileItemStatus;
  verdict: MobileItemVerdict;
  building: { id: string; name: string } | null;
  room: { id: string; name: string } | null;
  pendingReviewCount: number;
  /** Existing inventory_conflicts row, so removing the provisional direct query
   * does not erase conflict visibility from mobile. */
  conflictOpenId: string | null;
  lastUpdatedAt: string | null;
}

export interface MobileInventoryPage {
  items: MobileInventoryItem[];
  nextCursor: string | null;
  total: number;
}

export interface MobileItemDetail {
  item: MobileInventoryItem;
  recentActivity: {
    id: string;
    at: string;
    label: string;
    detail: string;
    /** True only for a count change the undo RPC would accept. */
    undoable: boolean;
  }[];
  bestOffer: { vendorName: string; unitPrice: number; sourceUrl: string | null } | null;
}

export type MobileReviewDirection = 'add' | 'remove';

export interface MobileReviewChange {
  /** Zero-based position in the persisted source array. Malformed entries may leave gaps. */
  changeIndex: number;
  kind: 'added' | 'removed' | 'moved' | 'delta';
  inventoryItemId: string | null;
  /** Best catalog match preselected for one-tap confirm (inference only). */
  suggestedItemId: string | null;
  itemName: string;
  /** Signed as stored; 0 means the camera did not check the count and a person must type it. Direction stays explicit. */
  quantity: number;
  /** The stated direction when the sign is unknown to the reviewer (text-v1 question), else derived from the sign. */
  direction: MobileReviewDirection | null;
  confidence: number;
  ambiguous: boolean;
  willApply: boolean;
  /** True when the change cannot be applied until a person names the item. */
  needsItemChoice: boolean;
}

export interface MobileReviewItem {
  id: string;
  source: MobileReviewSource;
  capturedAt: string;
  cameraLabel: string;
  roomId: string | null;
  roomName: string | null;
  imageUrl: string | null;
  /**
   * One plain sentence to answer, by row (`apps/web/lib/mobile/review.ts`):
   * (1) a text-v1 row whose change is synthetic (no single delta rides it):
   * the composed `reviewQuestion` — room, direction, quantity, plus the
   * activity note when the item is unknown; (2) a text-v1 row carrying one
   * delta, and every imagery-era row: the agent's `activityNote`, else the
   * web's fallback sentence, null when the camera has exactly one confirmable
   * proposal; (3) `camera_event` rows: always null — the photo is the question.
   */
  question: string | null;
  /** Problems that must stay visible; a record with issues can only be closed as "nothing changed". */
  issues: string[];
  changes: MobileReviewChange[];
}

export interface MobileReviewPage {
  items: MobileReviewItem[];
  nextCursor: string | null;
  total: number;
}

export type MobileReviewDecision =
  | { action: 'reject' }
  | {
      action: 'approve_items';
      items: { source_index: number | null; inventory_item_id: string; quantity: number }[];
    } // inference_result
  | {
      action: 'approve';
      detections: {
        inventory_item_id: string;
        quantity: number;
        confidence: number;
        user_confirmed: true;
      }[];
    }; // camera_event

export type MobileReviewDecisionReceipt = { status: 'approved' | 'rejected' };

/**
 * What the add asks, from what the camera saw (the web's `addFromReadingOffer`):
 * `confirm_added` is one tap with the camera's count, `count_left` asks only how
 * many are left, `count_on_shelf` asks the name and the count on the shelf now.
 */
export type MobileReviewAddAsk = 'confirm_added' | 'count_left' | 'count_on_shelf';

/**
 * Adding the product a camera reading saw to the reading's room, as the web card
 * offers it. The count written is the one the person confirms; the camera's own
 * change is never applied on top of it.
 */
export interface MobileReviewAddOffer {
  /** The camera's own words for the new item, at most 200 characters. */
  name: string;
  /** The package the camera counted (`bottle`, `box`…); it becomes the room unit. */
  packageType: string;
  /** That package as one ("bottle") and as several ("bottles"). */
  unitOne: string;
  unitMany: string;
  /** True when the add leads the card: the camera said the room's list lacks it. */
  primary: boolean;
  ask: MobileReviewAddAsk;
  /** The count the one tap writes (`confirm_added`), else null. */
  shelfCount: number | null;
}

/**
 * The camera chose a room item but counted another unit than the item's. One at
 * a time: the person may say one item is one package, which changes no count.
 * Cases or packs: nothing to switch; the change is entered in the item's unit.
 */
export type MobileReviewUnitSwitch =
  | {
      kind: 'count_in_package';
      itemId: string;
      itemName: string;
      packageType: string;
      packageOne: string;
      packageMany: string;
      /** The count on hand now, so the question can say what it would read. */
      quantityOnHand: number | null;
    }
  | {
      kind: 'counted_in_other_unit';
      itemId: string;
      itemName: string;
      packageMany: string;
      unitMany: string;
    };

/**
 * GET /api/mobile/review/inference_result/[id]/extras — what a camera card offers
 * beyond confirm / name the item / nothing changed. A route of its own because
 * installed builds parse `MobileReviewItem` with `.strict()` schemas.
 */
export interface MobileReviewExtras {
  /** The card's question when the camera said the product is not on the room's list. */
  question: string | null;
  add: MobileReviewAddOffer | null;
  unitSwitch: MobileReviewUnitSwitch | null;
}

/** POST /api/mobile/review/inference_result/[id]/add-to-room — the person's answer. */
export interface MobileReviewAddInput {
  display_name: string;
  quantity_on_shelf: number;
  /** The count is the camera's own (the one tap): the server checks it again. */
  count_from_camera?: boolean;
}

export type MobileReviewAddResult =
  | {
      outcome: 'added';
      inventoryItemId: string;
      displayName: string;
      quantityOnHand: number;
      /** True when an earlier copy of this request made the row. */
      replayed: boolean;
    }
  | {
      outcome: 'already_on_list';
      /** The row already on the list, when it can be read; nothing was written. */
      inventoryItemId: string | null;
      displayName: string | null;
      /** True when that row was added after the camera saw the change. */
      addedAfterReading: boolean;
      message: string;
    };

/** PUT /api/mobile/inventory/[id]/unit — the room unit an item's count is in now. */
export interface MobileItemUnitReceipt {
  id: string;
  unit: string;
}

export interface MobileScanItem {
  name: string;
  /**
   * Null means the vision model could not establish a trustworthy count. The
   * review UI must require the user to enter a non-negative integer before save;
   * no normalizer may silently turn null into 0 or 1.
   */
  quantity: number | null;
  unit: string;
  brand: string | null;
  codes: string[];
  countConfidence: 'high' | 'low';
  suggestion: {
    id: string;
    name: string;
    score: number;
    via: 'code' | 'alias' | 'name';
  } | null;
}

export interface MobileScanAnalysis {
  /** New scans use Claude; roboflow remains valid for cached historical replies. */
  engine: 'roboflow' | 'claude';
  items: MobileScanItem[];
}

/** One line of a confirmed shelf count, as the person on the handheld left it. */
export interface MobileScanCommitLine {
  inventory_item_id: string;
  counted_quantity: number;
  /**
   * Product codes the analysis read off this line's label, riding along so the
   * server can silently attach them to the confirmed product (PM-418). Never
   * affects the count itself; omitted when the scan saw none.
   */
  codes?: string[];
}

/**
 * What a committed shelf count actually changed.
 *
 * `applied` holds only the lines whose count DIFFERED from what was on record —
 * confirming a line that was already correct is a real outcome and is counted in
 * `line_count`, but writes nothing. `replayed` is true when the request id had
 * already been spent, in which case this is the original receipt.
 */
export interface MobileScanCommitReceipt {
  commit_id: string | null;
  room_id: string;
  line_count: number;
  applied: {
    inventory_item_id: string;
    change_id: string;
    previous_quantity: number;
    counted_quantity: number;
  }[];
  replayed: boolean;
}

/**
 * Result of scanning a single barcode. `match` is null when the code is not
 * stocked by this organization — the caller must offer the normal add path
 * rather than inventing a product.
 */
export interface MobileBarcodeMatch {
  /** The canonicalized code that was looked up, not the raw scanner payload. */
  code: string;
  match: MobileScanItem['suggestion'];
}

export type MobileReservedRoomKind = 'unassigned' | 'receiving' | null;

export interface MobileRoom {
  id: string;
  name: string;
  buildingId: string | null;
  reservedKind: MobileReservedRoomKind;
  canCapture: boolean;
  cameraLive: boolean;
  /** Number of active inventory rows, not units or distinct products. */
  inventoryCount: number;
  criticalCount: number;
  moveCount: number;
  lowCount: number;
  attentionCount: number;
}

export interface MobileBuilding {
  id: string | null;
  name: string;
  address: string | null;
  /** Number of active inventory rows, not units or distinct products. */
  inventoryCount: number;
  criticalCount: number;
  moveCount: number;
  lowCount: number;
  attentionCount: number;
  rooms: MobileRoom[];
}

export interface MobileLocationsResponse {
  buildings: MobileBuilding[];
}

/**
 * How fresh a room's last count is (sub-project C, PM-410): counted within 7
 * days → `fresh`, 8–30 → `aging`, older → `stale`, no count ever → `never`.
 * It colours nothing and gates nothing — a recount is a convenience, not the
 * mechanism that keeps the system honest.
 */
export type MobileCountFreshnessTier = 'fresh' | 'aging' | 'stale' | 'never';

/** One countable room in the handheld's recount plan. Reserved rooms never appear. */
export interface MobileRecountRoom {
  id: string;
  name: string;
  buildingName: string;
  /** Number of active inventory rows in the room, the same read the room list shows. */
  itemCount: number;
  lastCountedAt: string | null;
  freshness: {
    tier: MobileCountFreshnessTier;
    /** "Counted 3 days ago", "Not counted in 6 weeks", "Never counted". */
    label: string;
    /** "Last count matched" / "Last count found 3 differences"; null when never counted. */
    sublabel: string | null;
  };
  /**
   * Whether the phone should suggest counting this room next (`never` or
   * `stale`, and only when something is stocked there — an empty room is
   * never asked for a count).
   */
  suggested: boolean;
}

/** `GET /api/mobile/recount`: rooms ordered never → stale → aging → fresh, then by name. */
export interface MobileRecountPlan {
  generatedAt: string;
  rooms: MobileRecountRoom[];
}

/**
 * The camera runtime's state as the web hub derives it (`HelperState` in
 * `lib/cameras/camera-hub.ts`), copied as a string union.
 */
export type MobileHelperState =
  'not_installed' | 'online' | 'offline' | 'update_required' | 'revoked';

/** One camera's operational state (`CameraOperationalState` on the web), copied as a string union. */
export type MobileCameraState = 'connected' | 'monitoring' | 'paused' | 'needs_setup' | 'error';

/**
 * The web hub's watch-pill tone (`WatchPillTone`), carried untouched so both
 * surfaces colour the same fact the same way. `null` is the bare neutral pill
 * — "watching, no events yet".
 */
export type MobileWatchPillTone = 'is-pos' | 'is-aqua' | 'is-warn' | 'is-err' | null;

/**
 * One camera on the handheld's status screen (sub-project E1). Everything here
 * is what the web's camera hub already derived — state, pill, counts — with
 * no identity, connection type, network address or credential: the phone
 * shows what is watching, never how it is reached.
 */
export interface MobileCamera {
  id: string;
  label: string;
  roomId: string | null;
  roomName: string | null;
  state: MobileCameraState;
  /** The web hub's `buildWatchPill` output: "Watching · last event 2h ago", "Needs setup" … */
  pill: { label: string; tone: MobileWatchPillTone };
  lastSeenAt: string | null;
  latestEventAt: string | null;
  /** Detections waiting in the Review queue for this camera. */
  pendingReviewCount: number;
  /** Shelf changes that matched no item in the room — explained, never counted as review work. */
  unrecognizedCount: number;
  lastError: string | null;
}

/** The web card's pill tone for the runtime line (`HelperTone` in `lib/cameras/helper-copy.ts`). */
export type MobileHelperTone = 'is-pos' | 'is-aqua' | 'is-warn';

/**
 * The camera-runtime line, exactly as the web card renders it for the same
 * hub: `resolveHelperCopy` picks the words and the tone — including the card's
 * own overrides (update before reconnecting, several runtimes online, how many
 * cameras an online runtime is really watching) — and the phone shows them.
 */
export interface MobileHelperLine {
  state: MobileHelperState;
  tone: MobileHelperTone;
  label: string;
  title: string;
  description: string;
  version: string | null;
  lastSeenAt: string | null;
}

/** `GET /api/mobile/cameras`: the web camera hub, read-only, for every role. */
export interface MobileCameraStatus {
  generatedAt: string;
  /**
   * `null` when the web hides its runtime card from this session (the Camera
   * Helper rollout gate, PM-284): while Helper setup is not switched on for the
   * session there is no runtime to describe, so the phone shows no runtime line.
   */
  helper: MobileHelperLine | null;
  cameras: MobileCamera[];
  /** How much of the location is actually being watched — the hub's own coverage. */
  coverage: { watching: number; attention: number; total: number };
  totalPendingReviews: number;
  /**
   * The deployment is not accepting vision results, so nothing any camera sees
   * is being recorded — the web says so instead of "all clear", and so must the phone.
   */
  inferenceDisabled: boolean;
}

const MOBILE_UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const SHELF_UPLOAD_REPLAY_PATTERN = new RegExp(
  `^pm-shelf-upload-v1\\.(${MOBILE_UUID_PATTERN})\\.([1-9][0-9]*)\\.jpeg$`,
);
const MOBILE_INVOICE_UPLOAD_EXTENSIONS = ['pdf', 'jpeg', 'png', 'heic', 'heif'] as const;
export type MobileInvoiceUploadExtension = (typeof MOBILE_INVOICE_UPLOAD_EXTENSIONS)[number];
const INVOICE_UPLOAD_REPLAY_PATTERN = new RegExp(
  `^pm-invoice-upload-v1\\.(${MOBILE_UUID_PATTERN})\\.([1-9][0-9]*)\\.(${MOBILE_INVOICE_UPLOAD_EXTENSIONS.join('|')})$`,
);

export function buildMobileShelfUploadReplayId(nonce: string, byteSize: number): string {
  if (
    !new RegExp(`^${MOBILE_UUID_PATTERN}$`).test(nonce) ||
    !Number.isSafeInteger(byteSize) ||
    byteSize <= 0
  ) {
    throw new Error('Shelf upload replay identity is invalid');
  }
  return `pm-shelf-upload-v1.${nonce}.${byteSize}.jpeg`;
}

export function parseMobileShelfUploadReplayId(
  value: string,
): Readonly<{ byteSize: number; nonce: string }> | null {
  const match = SHELF_UPLOAD_REPLAY_PATTERN.exec(value);
  if (!match) return null;
  const byteSize = Number(match[2]);
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0) return null;
  return { byteSize, nonce: match[1]! };
}

export function buildMobileShelfUploadObjectName(replayId: string): string {
  const replay = parseMobileShelfUploadReplayId(replayId);
  if (replay === null) throw new Error('Shelf upload replay identity is invalid');
  return `shelf-photo-jpeg-${replay.nonce}-${replay.byteSize}.jpg`;
}

export function buildMobileInvoiceUploadReplayId(
  nonce: string,
  byteSize: number,
  extension: MobileInvoiceUploadExtension,
): string {
  if (
    !new RegExp(`^${MOBILE_UUID_PATTERN}$`).test(nonce) ||
    !Number.isSafeInteger(byteSize) ||
    byteSize <= 0 ||
    !MOBILE_INVOICE_UPLOAD_EXTENSIONS.includes(extension)
  ) {
    throw new Error('Invoice upload replay identity is invalid');
  }
  return `pm-invoice-upload-v1.${nonce}.${byteSize}.${extension}`;
}

export function parseMobileInvoiceUploadReplayId(value: string): Readonly<{
  byteSize: number;
  extension: MobileInvoiceUploadExtension;
  nonce: string;
}> | null {
  const match = INVOICE_UPLOAD_REPLAY_PATTERN.exec(value);
  if (!match) return null;
  const byteSize = Number(match[2]);
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0) return null;
  return {
    byteSize,
    extension: match[3] as MobileInvoiceUploadExtension,
    nonce: match[1]!,
  };
}

export function buildMobileInvoiceUploadObjectName(replayId: string): string {
  const replay = parseMobileInvoiceUploadReplayId(replayId);
  if (replay === null) throw new Error('Invoice upload replay identity is invalid');
  return `invoice-${replay.nonce}-${replay.byteSize}.${replay.extension}`;
}
