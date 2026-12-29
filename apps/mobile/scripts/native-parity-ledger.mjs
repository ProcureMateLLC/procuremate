export const nativeParitySections = [
  {
    key: 'team',
    routes: ['apps/mobile/app/team.tsx'],
    controls: [
      'list members and pending invitations',
      'invite',
      'share failed-email invitation',
      'change role',
      'confirm removal',
      'revoke invitation',
      'back',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/team.ts',
      'apps/web/app/api/mobile/team/route.ts',
      'apps/web/app/api/team/route.ts',
    ],
    capability: null,
    roles: ['owner', 'manager'],
    offline: 'Stale in-memory data remains readable; mutations require a live session.',
    qaEvidence: [
      'apps/mobile/src/features/settings/__tests__/admin-screens.test.tsx',
      'apps/web/tests/unit/mobile-admin-adapters.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'billing',
    routes: ['apps/mobile/app/billing.tsx'],
    controls: [
      'current subscription and amount',
      'renewal disclosure and consent',
      'provider payment management',
      'refresh status',
      'back',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/billing.ts',
      'apps/web/app/api/mobile/billing/route.ts',
      'apps/web/app/api/mobile/billing/checkout/route.ts',
      'apps/web/app/api/mobile/billing/portal/route.ts',
      'apps/web/lib/mobile/billing.ts',
    ],
    capability: null,
    roles: ['owner', 'manager'],
    offline:
      'Stale in-memory overview remains readable; Stripe sessions and status refresh require a connection.',
    qaEvidence: [
      'apps/mobile/src/features/settings/__tests__/admin-screens.test.tsx',
      'apps/web/tests/unit/mobile-admin-adapters.test.ts',
      'apps/web/lib/mobile/__tests__/billing.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'notification-rules',
    routes: ['apps/mobile/app/notification-rules.tsx'],
    controls: [
      'low stock',
      'camera offline',
      'review queue',
      'daily summary',
      'save preferences',
      'back',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/notification-rules.ts',
      'apps/web/app/api/mobile/notification-rules/route.ts',
      'apps/web/app/api/org/route.ts',
    ],
    capability: null,
    roles: ['owner', 'manager'],
    offline: 'Stale in-memory rules remain readable; saving requires a connection.',
    qaEvidence: [
      'apps/mobile/src/features/settings/__tests__/admin-screens.test.tsx',
      'apps/web/tests/unit/mobile-admin-adapters.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'workspace',
    routes: ['apps/mobile/app/workspace.tsx'],
    controls: ['suppliers', 'stock limits', 'back'],
    requiredControls: [],
    backendSources: ['apps/mobile/src/providers/session-bootstrap-provider.tsx'],
    capability: 'destination capabilities and role authorization',
    roles: ['owner', 'manager'],
    offline:
      'Workspace navigation uses the cached scoped identity; destination write restrictions apply.',
    qaEvidence: ['apps/mobile/src/providers/__tests__/session-bootstrap-provider.test.tsx'],
    state: 'complete',
  },
  {
    key: 'manage-locations',
    routes: ['apps/mobile/app/locations.tsx'],
    controls: ['create building', 'create room', 'rename', 'move room', 'confirm deletion', 'back'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/features/locations/manage-locations-screen.tsx',
      'apps/web/app/api/mobile/locations/route.ts',
      'apps/web/lib/mobile/location-manage.ts',
      'supabase/migrations/20260910190000_atomic_mobile_location_create.sql',
    ],
    capability: null,
    roles: ['owner', 'manager'],
    offline:
      'Cached locations remain readable; management requires a connection and creation retains its retry identity.',
    qaEvidence: [
      'apps/web/lib/mobile/__tests__/location-manage.test.ts',
      'supabase/tests/20260910190000_atomic_mobile_location_create.test.sql',
    ],
    state: 'complete',
  },
  {
    key: 'stock-limits',
    routes: ['apps/mobile/app/stock-limits.tsx'],
    controls: ['find item', 'load more', 'edit room target', 'save', 'back'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/features/inventory/stock-limits-screen.tsx',
      'apps/mobile/src/features/inventory/stock-limit-form.tsx',
      'apps/web/app/api/mobile/inventory/[id]/route.ts',
    ],
    capability: 'item_edit',
    roles: ['owner', 'manager'],
    offline: 'Cached inventory may remain readable; target changes need a connection.',
    qaEvidence: ['apps/web/app/api/mobile/inventory/[id]/__tests__/item-edit-routes.test.ts'],
    state: 'complete',
  },
  {
    key: 'suppliers',
    routes: ['apps/mobile/app/suppliers.tsx'],
    controls: ['list', 'add supplier', 'edit supplier', 'confirm removal', 'pagination', 'back'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/suppliers.ts',
      'apps/web/app/api/mobile/vendors/route.ts',
      'apps/web/lib/vendor-universe/manage-http.ts',
    ],
    capability: null,
    roles: ['owner', 'manager'],
    offline: 'Cached supplier list remains readable; writes require a live session.',
    qaEvidence: [
      'apps/mobile/src/features/suppliers/__tests__/suppliers-screen.test.tsx',
      'apps/web/app/api/mobile/vendors/__tests__/route.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'entry',
    routes: [
      'apps/mobile/app/_layout.tsx',
      'apps/mobile/app/(tabs)/_layout.tsx',
      'apps/mobile/app/index.tsx',
      'apps/mobile/app/+native-intent.ts',
    ],
    controls: [
      'root session guard',
      'native tab navigation',
      'session-aware redirect',
      'validated native URL rewriting',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/providers/session-bootstrap-provider.tsx',
      'apps/mobile/src/lib/navigation/native-intent.ts',
      'apps/mobile/src/lib/observability/sentry.ts',
    ],
    capability: null,
    roles: ['public', 'staff', 'admin'],
    offline: 'scoped bootstrap persists for a labeled read-only cold launch',
    qaEvidence: [
      'apps/mobile/src/lib/navigation/__tests__/native-intent.test.ts',
      'apps/mobile/src/providers/__tests__/session-bootstrap-provider.test.tsx',
      'apps/mobile/src/lib/observability/__tests__/scrub.test.ts',
      'apps/mobile/src/lib/observability/__tests__/sentry.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'authentication',
    routes: [
      'apps/mobile/app/(auth)/_layout.tsx',
      'apps/mobile/app/(auth)/recovery.tsx',
      'apps/mobile/app/(auth)/reset-password.tsx',
      'apps/mobile/app/(auth)/sign-in.tsx',
      'apps/mobile/app/(auth)/sign-up.tsx',
      'apps/mobile/app/auth/callback.tsx',
    ],
    controls: ['email sign-in', 'Google sign-in', 'sign-up', 'recovery', 'password reset'],
    requiredControls: [],
    backendSources: ['apps/mobile/src/lib/auth/client.ts', 'apps/mobile/src/lib/auth/callback.ts'],
    capability: null,
    roles: ['public'],
    offline: 'authentication requires a connection and fails explicitly offline',
    qaEvidence: [
      'apps/mobile/src/features/auth/__tests__/auth-screen.test.tsx',
      'apps/mobile/src/lib/auth/__tests__/auth-intent.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'onboarding',
    routes: [
      'apps/mobile/app/(onboarding)/_layout.tsx',
      'apps/mobile/app/(onboarding)/index.tsx',
      'apps/mobile/app/(onboarding)/facility.tsx',
      'apps/mobile/app/(onboarding)/buildings.tsx',
      'apps/mobile/app/(onboarding)/rooms.tsx',
      'apps/mobile/app/(onboarding)/items.tsx',
      'apps/mobile/app/(onboarding)/volume.tsx',
      'apps/mobile/app/(onboarding)/confirm.tsx',
    ],
    controls: [
      'facility details',
      'building setup',
      'room setup',
      'starting items',
      'volume estimate',
      'confirmation submit',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/features/onboarding/api.ts',
      'apps/web/app/api/mobile/onboarding/route.ts',
      'apps/web/app/api/mobile/inventory/route.ts',
    ],
    // The items step (behind `onboarding_capture`) lands typed and scanned
    // stock in the room on screen via the room-scoped create seam; only the
    // rooms-failed-to-load fallback still stages typed items in Receiving,
    // and says so.
    capability: 'the items step needs onboarding_capture',
    roles: ['new organization admin'],
    offline: 'per-user draft persists in AsyncStorage; submission requires a connection',
    qaEvidence: ['apps/mobile/src/features/onboarding/__tests__/flow.test.tsx'],
    state: 'complete',
  },
  {
    key: 'home',
    routes: ['apps/mobile/app/(tabs)/home.tsx'],
    controls: ['refresh', 'review action', 'move action', 'buy action', 'exact record links'],
    requiredControls: [],
    backendSources: ['apps/mobile/src/lib/api/today.ts', 'apps/web/app/api/mobile/today/route.ts'],
    capability: null,
    roles: ['staff', 'admin'],
    offline: 'last verified Today snapshot persists and is labeled read-only',
    qaEvidence: [
      'apps/mobile/src/features/home/__tests__/home-screen.test.tsx',
      'apps/mobile/src/lib/navigation/__tests__/destination.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'buy',
    routes: [
      'apps/mobile/app/(tabs)/buy.tsx',
      'apps/mobile/app/checkout.tsx',
      'apps/mobile/app/compare/[itemId].tsx',
    ],
    controls: [
      'approve',
      'dismiss',
      'mark purchased',
      'open vendor',
      'internal transfer',
      'buy again and show all',
      'deals',
      'search other stores and open a result',
      'compare stores and open a store page',
      'use a store offer',
      'cart',
      'review order: deliver to, packs, remove',
      'approve purchase',
      'view orders',
      'orders in progress',
    ],
    // Restock ships as new /api/mobile routes, never as a field on an existing
    // payload, so installed builds are unaffected. Every one is gated on the
    // server by requireRestockAccess (the phone shows `restock_unavailable` as
    // "coming soon"); searching other stores and ordering are for owners and
    // managers. An order the store may have received (a timeout, a dropped
    // answer, a 5xx without a refusal code) is shown as awaiting confirmation,
    // never as failed, and its lines leave the cart.
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/actions.ts',
      'apps/mobile/src/lib/api/action-commands.ts',
      'apps/mobile/src/lib/api/transfer.ts',
      'apps/web/app/api/mobile/inventory/[id]/transfer/route.ts',
      'apps/mobile/src/lib/api/shopping.ts',
      'apps/mobile/src/lib/api/buying.ts',
      'apps/mobile/src/lib/api/ordering.ts',
      'apps/mobile/src/features/buy/restock-cart.ts',
      'apps/mobile/src/features/buy/checkout-outcome.ts',
      'apps/web/app/api/mobile/buy/shopping/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/offers/route.ts',
      'apps/web/app/api/mobile/ordering/context/route.ts',
      'apps/web/app/api/mobile/ordering/orders/route.ts',
      'apps/web/app/api/buy/product-search/route.ts',
      'apps/web/lib/mobile/shopping.ts',
      'apps/web/lib/mobile/item-buying.ts',
      'apps/web/lib/mobile/ordering.ts',
      'apps/web/lib/ordering/place-order.ts',
    ],
    capability:
      'internal_transfer and server-derived recommendation actions; Restock reads, store search, and orders need requireRestockAccess on the server (no capability key)',
    roles: [
      'authenticated; server capabilities and command authorization govern writes; searching other stores and ordering are owners and managers only',
    ],
    offline:
      'no durable board snapshot; stale in-memory query data may remain read-only. The restock cart stays on the device per account and workspace, and a line older than 24 hours is dropped. Placing an order refuses offline and queues nothing.',
    qaEvidence: [
      'apps/mobile/src/features/buy/__tests__/buy-screen.test.tsx',
      'apps/mobile/src/lib/api/__tests__/transfer.test.ts',
      'apps/mobile/src/features/buy/__tests__/explore-supplies.test.tsx',
      'apps/mobile/src/features/buy/__tests__/shopping-sections.test.tsx',
      'apps/mobile/src/features/buy/__tests__/store-search.test.tsx',
      'apps/mobile/src/features/buy/__tests__/retailer-orders.test.tsx',
      'apps/mobile/src/features/buy/__tests__/compare-stores-screen.test.tsx',
      'apps/mobile/src/features/buy/__tests__/checkout-screen.test.tsx',
      'apps/mobile/src/features/buy/__tests__/restock-routes.test.tsx',
      'apps/mobile/src/features/buy/__tests__/restock-cart.test.ts',
      'apps/mobile/src/features/buy/__tests__/checkout-outcome.test.ts',
      'apps/mobile/src/features/buy/__tests__/presentation.test.ts',
      'apps/mobile/src/lib/api/__tests__/shopping.test.ts',
      'apps/mobile/src/lib/api/__tests__/buying.test.ts',
      'apps/mobile/src/lib/api/__tests__/ordering.test.ts',
      'apps/web/app/api/mobile/buy/shopping/__tests__/route.test.ts',
      'apps/web/app/api/mobile/inventory/[id]/offers/__tests__/route.test.ts',
      'apps/web/app/api/mobile/ordering/context/__tests__/route.test.ts',
      'apps/web/app/api/mobile/ordering/orders/__tests__/route.test.ts',
      'apps/web/app/api/buy/__tests__/product-search-route.test.ts',
      'apps/web/lib/mobile/__tests__/shopping.test.ts',
      'apps/web/lib/mobile/__tests__/ordering.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'scan',
    routes: ['apps/mobile/app/(tabs)/scan.tsx'],
    controls: [
      'room selection',
      'native camera capture',
      'photo library intake',
      'barcode lookup',
      'provisional count review',
      'confirmed count commit',
      'add new items to the room',
      'capture queue retry and discard',
    ],
    // Capture, reading, the durable queue and the commit are all built. A count
    // is written only through commit_scan_count, keyed by the capture's own
    // replay id, and only for lines matched to stock in the scanned room; a
    // line NOT stocked there is added through the room-scoped create seam with
    // the count the person confirmed, under a capture-derived replay key.
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/features/scan/use-scan-controller.ts',
      'apps/mobile/src/lib/api/scan.ts',
      'apps/mobile/src/lib/api/inventory.ts',
      'apps/mobile/src/lib/offline/capture-queue.ts',
      'apps/mobile/src/providers/capture-queue-runner.tsx',
      'apps/web/app/api/mobile/scan/analyze/route.ts',
      'apps/web/app/api/mobile/scan/barcode/route.ts',
      'apps/web/app/api/mobile/scan/commit/route.ts',
      'apps/web/app/api/mobile/inventory/route.ts',
      'apps/web/lib/inventory/scan-commit-command.ts',
      'apps/web/lib/inventory/mobile-item-create.ts',
    ],
    capability: 'atomic_scan_commit is enabled; adding new items needs onboarding_capture',
    roles: ['staff', 'admin'],
    offline:
      'captures persist in the app-private queue and upload when connectivity returns; reading requires a connection',
    qaEvidence: [
      'apps/mobile/src/features/scan/__tests__/scan-route.test.tsx',
      'apps/mobile/src/features/scan/__tests__/presentation.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'track',
    routes: [
      'apps/mobile/app/(tabs)/track/_layout.tsx',
      'apps/mobile/app/(tabs)/track/index.tsx',
      'apps/mobile/app/(tabs)/track/item/[itemId].tsx',
      'apps/mobile/app/(tabs)/track/room/[roomId].tsx',
    ],
    controls: [
      'inventory filters',
      'item actions',
      'correct the count from item detail',
      'remove an item from item detail',
      'restore a removed item from item detail',
      'undo an undoable activity row from item detail',
      'rooms',
      'create and share a room QR code',
      'enable, disable, and confirm QR replacement',
      'add items to a room',
      'exact deep links',
      'price summary',
      'reorder date: why this date and its next action (set a target or check prices)',
      'compare stores',
      'watch stores and save',
      'ask Argus',
    ],
    // Deciding a detection is the Review screen's job (the `review` section
    // below), not Track's: with `review_decision` on, a `needs_review` arrival
    // forwards straight to that screen — or, while the flag is off, lands on
    // the inventory list narrowed to items holding changes with the web
    // hand-off panel as the fallback.
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/inventory.ts',
      'apps/mobile/src/lib/api/locations.ts',
      'apps/mobile/src/features/inventory/item-detail-screen.tsx',
      'apps/web/app/api/mobile/inventory/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/restore/route.ts',
      'apps/web/app/api/mobile/inventory/changes/[id]/undo/route.ts',
      'apps/web/lib/inventory/mobile-item-create.ts',
      'apps/web/lib/mobile/item-detail.ts',
      'apps/mobile/src/lib/api/room-qr.ts',
      'apps/web/app/api/mobile/rooms/[id]/qr/route.ts',
      'apps/web/lib/room-qr/manage.ts',
      'apps/mobile/src/lib/api/buying.ts',
      'apps/mobile/src/features/inventory/item-buying.tsx',
      'apps/mobile/src/features/inventory/watched-stores.tsx',
      'apps/web/app/api/mobile/inventory/[id]/buying/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/watch/route.ts',
      'apps/web/lib/mobile/item-buying.ts',
      'apps/web/lib/mobile/item-buying-load.ts',
    ],
    // Correcting the count rides the scan-commit seam (a one-line call, gated
    // on atomic_scan_commit); remove, restore, and undo are three new
    // /api/mobile routes gated on item_edit, shipped true because no store
    // build has landed to protect yet. The item's buying section (price,
    // reorder date, where to buy) is a separate read, so a Restock refusal
    // leaves the rest of the item detail untouched.
    capability:
      'internal_transfer is capability-gated; adding items needs onboarding_capture; item_edit gates remove/restore/undo; correcting the count needs atomic_scan_commit; the buying section needs requireRestockAccess on the server, and saving watched stores needs vendor.manage',
    roles: ['staff', 'admin'],
    offline: 'no durable section snapshot; stale in-memory query data may remain read-only',
    qaEvidence: [
      'apps/mobile/src/features/track/__tests__/tracking-integration.test.tsx',
      'apps/mobile/src/features/inventory/__tests__/item-detail-screen.test.tsx',
      'apps/web/app/api/mobile/inventory/[id]/__tests__/item-edit-routes.test.ts',
      'apps/mobile/src/features/locations/__tests__/room-qr-sheet.test.tsx',
      'apps/web/lib/room-qr/__tests__/manage.test.ts',
      'apps/web/app/api/mobile/rooms/[id]/qr/__tests__/route.test.ts',
      'apps/mobile/src/features/inventory/__tests__/item-buying.test.tsx',
      'apps/mobile/src/features/inventory/__tests__/watched-stores.test.tsx',
      'apps/mobile/src/features/track/__tests__/track-routes.test.tsx',
      'apps/web/app/api/mobile/inventory/[id]/buying/__tests__/route.test.ts',
      'apps/web/app/api/mobile/inventory/[id]/watch/__tests__/route.test.ts',
      'apps/web/lib/mobile/__tests__/item-buying.test.ts',
      'apps/web/lib/mobile/__tests__/item-buying-load.test.ts',
    ],
    // Complete rather than gated: reviewing a detection was the one thing this
    // section withheld, and it now belongs to the `review` section (native on
    // both halves) rather than to Track. Nothing here is waiting on work.
    state: 'complete',
  },
  {
    key: 'review',
    routes: [
      'apps/mobile/app/(tabs)/track/review/index.tsx',
      'apps/mobile/app/(tabs)/track/review/[source]/[reviewId].tsx',
    ],
    // Confirm / name the item / nothing changed are the three decisions on a
    // card; load more pages the queue through the server cursor; forward from
    // Track is the needs_review arrival (push tap, Today card, deep link)
    // replacing itself with this screen, and the Track tab badge is fed by the
    // same Today count so the two can never disagree.
    controls: [
      'confirm a proposal',
      'name the item',
      'nothing changed',
      'add a product the room does not list',
      'count an item in the camera package',
      'load more',
      'forward from Track',
      'Track tab badge',
    ],
    requiredControls: [],
    // The phone decides through the web's own writes: the queue read
    // (lib/mobile/review.ts, lib/review/load.ts) is ungated, the decision POST
    // (lib/review/decide.ts — shared with the web route and Argus) is gated on
    // review_decision and forwards to
    // reject_inference_result, approve_inference_result_items, or
    // accept_vision_detection unchanged. Nothing is decided on the phone or in
    // the mobile route. A camera card's extras (the add of a product the room
    // does not list, and the unit switch) are their own read and writes,
    // because installed builds parse the review item `.strict()`: the offer is
    // the web card's own addFromReadingOffer and unitAdvice, the add is the
    // web's addReadingToRoom (add_camera_reading_to_room, gated on
    // review_decision), and the switch is the web item edit's
    // update_inventory_metadata (gated on item_edit).
    backendSources: [
      'apps/mobile/src/lib/api/review.ts',
      'apps/mobile/src/lib/api/inventory.ts',
      'apps/web/lib/review/load.ts',
      'apps/web/lib/review/decide.ts',
      'apps/web/lib/review/add-to-room-command.ts',
      'apps/web/lib/mobile/review-extras.ts',
      'apps/web/lib/mobile/review-extras-load.ts',
      'apps/web/app/api/mobile/review/route.ts',
      'apps/web/app/api/mobile/review/[source]/[id]/route.ts',
      'apps/web/app/api/mobile/review/[source]/[id]/extras/route.ts',
      'apps/web/app/api/mobile/review/[source]/[id]/add-to-room/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/unit/route.ts',
    ],
    capability: 'review_decision gates deciding; the queue read is ungated',
    roles: ['staff', 'admin'],
    offline:
      'no durable queue snapshot; stale in-memory query data may remain read-only; deciding needs a connection and fails explicitly offline',
    qaEvidence: [
      'apps/mobile/src/features/review/__tests__/presentation.test.ts',
      'apps/mobile/src/features/review/__tests__/review-screen.test.tsx',
      'apps/mobile/src/features/review/__tests__/review-route.test.tsx',
      'apps/mobile/src/features/review/__tests__/camera-card-extras.test.tsx',
      'apps/mobile/src/features/track/__tests__/track-screen.test.tsx',
      'apps/mobile/src/components/navigation/__tests__/tab-bar.test.tsx',
      'apps/mobile/src/lib/api/__tests__/review.test.ts',
      'apps/mobile/src/lib/navigation/__tests__/destination.test.ts',
      'apps/mobile/src/lib/query/__tests__/invalidation.test.ts',
      'apps/web/lib/mobile/__tests__/review.test.ts',
      'apps/web/lib/review/__tests__/load.test.ts',
      'apps/web/lib/review/__tests__/decide.test.ts',
      'apps/web/app/api/mobile/review/__tests__/read-routes.test.ts',
      'apps/web/app/api/mobile/review/__tests__/decide-route.test.ts',
      'apps/web/app/api/mobile/review/__tests__/extras-route.test.ts',
      'apps/web/app/api/mobile/review/__tests__/add-to-room-route.test.ts',
      'apps/web/app/api/mobile/inventory/[id]/unit/__tests__/route.test.ts',
      'apps/web/lib/mobile/__tests__/review-extras.test.ts',
      'apps/web/lib/mobile/__tests__/review-extras-load.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'recount',
    routes: ['apps/mobile/app/(tabs)/track/recount.tsx'],
    // The recount rhythm (spec 2026-09-02, sub-project C): walk the rooms the
    // server's plan suggests, confirm every line, and see what differed before
    // moving on. Entered from the Today count card, from Track Rooms, and from
    // one room's detail (single-room mode via the `room` route param).
    controls: [
      'count a room',
      'save every line',
      'skip a room',
      'see what differed',
      'count from the room detail',
      'count from Track rooms',
      'capture a shelf to prefill the numbers',
    ],
    requiredControls: [],
    // The phone decides nothing: the plan (order, freshness, suggestions) is
    // built server-side from count-freshness, and every save is the same
    // commit_scan_count the scan screen uses, replay-safe by its own
    // (organization, request_id) key — one key per room attempt, chunked past
    // the server's 100-line cap.
    backendSources: [
      'apps/mobile/src/lib/api/recount.ts',
      'apps/mobile/src/lib/api/scan.ts',
      'apps/web/app/api/mobile/recount/route.ts',
      'apps/web/lib/mobile/recount.ts',
      'apps/web/lib/inventory/count-freshness.ts',
      'apps/web/app/api/mobile/scan/commit/route.ts',
      // The optional shelf photo is the Scan screen's own capture path
      // (controller, durable queue, hosted-vision disclosure); it only
      // prefills numbers the person still checks and saves.
      'apps/web/app/api/mobile/scan/analyze/route.ts',
    ],
    capability: 'atomic_scan_commit gates saving a count; the plan read is ungated',
    roles: ['staff', 'admin'],
    offline:
      'no durable plan snapshot; stale in-memory query data may remain read-only; saving a count needs a connection, fails explicitly offline, and keeps the typed numbers for the retry',
    qaEvidence: [
      'apps/mobile/src/features/recount/__tests__/recount-screen.test.tsx',
      'apps/mobile/src/features/recount/__tests__/recount-route.test.tsx',
      'apps/mobile/src/features/recount/__tests__/route-params.test.ts',
      'apps/mobile/src/features/recount/__tests__/summary.test.ts',
      'apps/mobile/src/features/recount/__tests__/room-lines.test.ts',
      'apps/mobile/src/features/recount/__tests__/commit-plan.test.ts',
      'apps/mobile/src/features/recount/__tests__/capture-prefill.test.ts',
      'apps/mobile/src/features/recount/__tests__/room-count-form.test.tsx',
      'apps/mobile/src/features/rooms/__tests__/use-room-stepper.test.ts',
      'apps/mobile/src/features/locations/__tests__/rooms-screen.test.tsx',
      'apps/mobile/src/features/locations/__tests__/room-detail-screen.test.tsx',
      'apps/mobile/src/features/home/__tests__/action-card.test.tsx',
      'apps/mobile/src/lib/api/__tests__/recount.test.ts',
      'apps/mobile/src/lib/navigation/__tests__/destination.test.ts',
      'apps/mobile/src/lib/query/__tests__/invalidation.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'more',
    routes: ['apps/mobile/app/(tabs)/more.tsx'],
    controls: ['profile', 'billing and plan', 'settings', 'notifications', 'help & privacy'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/features/more/live-more-screen.tsx',
      'apps/mobile/src/lib/api/web-handoff.ts',
    ],
    capability: 'destination capabilities',
    roles: ['staff', 'admin'],
    offline: 'only offline-safe destinations remain available',
    qaEvidence: [
      'apps/mobile/src/features/more/__tests__/more-route.test.tsx',
      'apps/mobile/src/lib/navigation/__tests__/destination.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'argus',
    routes: ['apps/mobile/app/argus.tsx'],
    controls: ['new thread', 'send or stop', 'confirm proposal', 'cancel proposal'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/chat.ts',
      'apps/mobile/src/lib/api/chat-stream.ts',
      'apps/mobile/src/features/argus/use-argus-controller.ts',
    ],
    capability: 'chat and proposal capabilities',
    roles: ['staff', 'admin'],
    offline: 'dedicated offline screen hides chat controls and does not expose a transcript',
    qaEvidence: [
      'apps/mobile/src/features/argus/__tests__/argus-screen.test.tsx',
      'apps/mobile/src/features/argus/__tests__/proposal-card.test.tsx',
    ],
    state: 'complete',
  },
  {
    key: 'invoices',
    routes: ['apps/mobile/app/invoices.tsx', 'apps/mobile/app/invoices/[invoiceId].tsx'],
    controls: [
      'invoice list',
      'invoice detail',
      'native document and photo intake',
      'native invoice reading',
      'native invoice filing',
      'find product',
      'add as new product',
      'apply to stock',
      'close without applying',
    ],
    // Intake, reading and filing are native. The invoice detail is where every
    // extracted line gets matched: Find product searches existing stock, Add
    // as new product creates the row with zero stock through the room-scoped
    // create seam. Once every stockable line is matched, Apply to stock calls
    // the ledger-claimed approve route, which stocks the whole invoice through
    // the shared stockDelivery engine in one pass; Close without applying
    // rejects the invoice instead and stocks nothing. There is NO web
    // continuation — the web invoice pages were deleted; the handheld is the
    // only invoice client. Captures are copied into exact-scope app-private
    // storage before network work and drain on reconnect.
    // The phone's response schemas are `.strict()`, so an additive server field is a
    // breaking change for any installed build; matched/canonicalItemId predate any build.
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/invoices.ts',
      'apps/mobile/src/lib/api/invoice-intake.ts',
      'apps/mobile/src/lib/offline/invoice-queue.ts',
      'apps/mobile/src/lib/offline/invoice-files.ts',
      'apps/web/app/api/mobile/invoices/route.ts',
      'apps/web/app/api/mobile/invoices/file/route.ts',
      'apps/web/lib/invoices/mobile-file.ts',
      'apps/web/lib/invoices/mobile-approve.ts',
      'apps/web/app/api/mobile/invoices/[id]/approve/route.ts',
      'apps/web/app/api/mobile/invoices/[id]/reject/route.ts',
      'apps/web/lib/mobile/invoices.ts',
    ],
    capability: 'invoice_approval gates filing, applying, and closing; staff cannot decide',
    roles: ['authenticated; server policy governs invoice visibility'],
    offline: 'durable exact-scope file queue uploads and extracts captures on reconnect',
    qaEvidence: [
      'apps/mobile/src/features/invoices/__tests__/invoices-screen.test.tsx',
      'apps/mobile/src/features/invoices/__tests__/invoice-detail-screen.test.tsx',
      'apps/mobile/src/features/invoices/__tests__/invoice-intake-card.test.tsx',
      'apps/mobile/src/features/invoices/__tests__/line-mapping.test.ts',
      'apps/web/lib/invoices/__tests__/mobile-approve.test.ts',
      'apps/web/app/api/mobile/invoices/[id]/__tests__/approve-reject-routes.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'notifications',
    routes: [
      'apps/mobile/app/notifications.tsx',
      'apps/mobile/app/notifications/[notificationId].tsx',
    ],
    controls: [
      'refresh',
      'load older',
      'exact destination',
      'automatic read receipt',
      'native push registration and delivery',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/notifications.ts',
      'apps/web/app/api/mobile/notifications/route.ts',
    ],
    capability: 'push_ios enables direct APNs registration and delivery on iOS',
    roles: ['staff', 'admin'],
    offline: 'no durable feed snapshot; stale in-memory query data may remain read-only',
    qaEvidence: [
      'apps/mobile/src/features/notifications/__tests__/notifications-screen.test.tsx',
      'apps/mobile/src/features/notifications/__tests__/notification-resolver-screen.test.tsx',
      'apps/mobile/src/lib/notifications/__tests__/push.test.ts',
      'apps/web/app/api/mobile/device-token/__tests__/route.test.ts',
      'supabase/tests/20260812103033_device_token_rebind_and_unregister.test.sql',
    ],
    state: 'complete',
  },
  {
    key: 'profile',
    routes: ['apps/mobile/app/profile.tsx', 'apps/mobile/app/ai-usage.tsx'],
    controls: [
      'back',
      'account and organization summary',
      'verified email change',
      'native team and billing',
      'shared workspace AI usage card and standalone usage screen',
      'retry usage or connection',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/providers/session-bootstrap-provider.tsx',
      'apps/mobile/src/lib/api/ai-usage.ts',
      'apps/mobile/src/features/profile/use-ai-usage.ts',
      'apps/mobile/src/features/profile/ai-usage-panel.tsx',
      'apps/mobile/src/lib/auth/client.ts',
    ],
    capability: null,
    roles: ['staff', 'admin'],
    offline:
      'Cached bootstrap identity remains; the standalone usage screen labels in-memory cached usage or explains its absence. Current usage requires a connection.',
    qaEvidence: [
      'apps/mobile/src/features/profile/__tests__/profile-screen.test.tsx',
      'apps/mobile/src/features/profile/__tests__/ai-usage-route.test.tsx',
      'apps/mobile/src/features/profile/__tests__/email-change-form.test.tsx',
      'apps/mobile/src/lib/auth/__tests__/client.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'receiving',
    routes: ['apps/mobile/app/receiving.tsx', 'apps/mobile/app/receiving/[receivingId].tsx'],
    controls: [
      'receiving list',
      'delivery detail',
      'delivery check-in',
      'source-backed stock placement transfer',
      'record partial, wrong-item, or damaged delivery',
      'open supplier follow-up',
      'resolve delivery exception',
    ],
    // Check-in reuses stockDelivery, the one stocking engine invoice-approve
    // also uses. That engine is a sequence of writes rather than a single
    // transaction, so the guarantee is AT MOST ONCE: the request key is claimed
    // before the first write, and a check-in that failed part way is refused
    // rather than retried into a double-stock.
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/receiving.ts',
      'apps/mobile/src/lib/api/transfer.ts',
      'apps/web/app/api/mobile/receiving/route.ts',
      'apps/web/app/api/mobile/receiving/check-in/route.ts',
      'apps/web/lib/receiving/mobile-check-in.ts',
      'apps/mobile/src/lib/api/delivery-exceptions.ts',
      'apps/web/app/api/mobile/receiving/exceptions/route.ts',
      'apps/web/app/api/mobile/inventory/[id]/transfer/route.ts',
    ],
    capability: 'atomic_receiving and internal_transfer are enabled',
    roles: ['staff', 'admin'],
    offline: 'no durable receiving snapshot; stale in-memory data may remain read-only',
    qaEvidence: [
      'apps/mobile/src/features/receiving/__tests__/receiving-detail-screen.test.tsx',
      'apps/mobile/src/features/receiving/__tests__/delivery-exception-form.test.tsx',
      'apps/mobile/src/lib/api/__tests__/transfer.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'reports',
    routes: ['apps/mobile/app/reports.tsx', 'apps/mobile/app/reports/[reportKey].tsx'],
    controls: ['report list', 'report period', 'report detail'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/reports.ts',
      'apps/web/app/api/mobile/reports/route.ts',
    ],
    capability: null,
    roles: ['authenticated; server policy governs report visibility'],
    offline: 'no durable report snapshot; stale in-memory query data may remain read-only',
    qaEvidence: ['apps/mobile/src/features/reports/__tests__/reports-screen.test.tsx'],
    state: 'complete',
  },
  {
    key: 'requests',
    routes: ['apps/mobile/app/requests.tsx', 'apps/mobile/app/requests/[requestId].tsx'],
    controls: ['create', 'approve', 'decline', 'send', 'receive', 'filter'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/requests.ts',
      'apps/web/app/api/mobile/requests/route.ts',
    ],
    capability: 'request_actions and server-derived allowedActions',
    roles: ['staff', 'admin with transition-specific authorization'],
    offline: 'no durable request snapshot; stale in-memory query data may remain read-only',
    qaEvidence: [
      'apps/mobile/src/features/requests/__tests__/requests-screen.test.tsx',
      'apps/mobile/src/features/requests/__tests__/request-detail-screen.test.tsx',
    ],
    state: 'complete',
  },
  {
    key: 'account-deletion-requests',
    routes: ['apps/mobile/app/account-deletion.tsx'],
    controls: ['explicit self-confirmation', 'request status', 'cancel pending request', 'back'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/account-deletion.ts',
      'apps/web/app/api/mobile/account-deletion/route.ts',
      'apps/web/lib/account/deletion.ts',
      'supabase/migrations/20260905225116_account_deletion_requests.sql',
    ],
    capability: 'ACCOUNT_DELETION_REQUESTS_ENABLED defaults off pending the release gate',
    roles: ['staff', 'admin', 'onboarding'],
    offline: 'connection required; deletion requests are never queued for automatic replay',
    qaEvidence: [
      'apps/mobile/src/features/settings/__tests__/account-deletion-screen.test.tsx',
      'apps/web/app/api/mobile/account-deletion/__tests__/route.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'settings',
    routes: ['apps/mobile/app/settings.tsx'],
    controls: [
      'theme and accessibility preferences',
      'privacy links',
      'help & privacy',
      'clear downloaded data',
      'profile and AI usage',
      'manager billing, team, supplier and stock limit, and notification rule navigation',
      'secure sign-out',
      'open self-service account deletion',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/preferences/runtime.ts',
      'apps/mobile/src/lib/auth/session-cleanup.ts',
      'apps/mobile/src/lib/api/billing.ts',
    ],
    capability: 'destination permissions and capabilities',
    roles: ['staff', 'admin'],
    offline:
      'Preferences and cache cleanup are local; destination screens enforce their own offline restrictions.',
    qaEvidence: [
      'apps/mobile/src/features/settings/__tests__/settings-screen.test.tsx',
      'apps/mobile/src/lib/auth/__tests__/session-cleanup.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'timeline',
    routes: ['apps/mobile/app/timeline.tsx'],
    controls: ['search', 'direction/source filters', 'pagination', 'back'],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/timeline.ts',
      'apps/web/app/api/mobile/timeline/route.ts',
    ],
    capability: null,
    roles: ['staff', 'admin'],
    offline: 'no durable timeline snapshot; stale in-memory query data may remain read-only',
    qaEvidence: ['apps/mobile/src/features/timeline/__tests__/timeline-screen.test.tsx'],
    state: 'complete',
  },
  {
    key: 'cameras',
    routes: ['apps/mobile/app/cameras.tsx'],
    // Camera status (spec 2026-09-02, sub-project E1): the web camera hub,
    // read-only, for every role — the runtime line in the web card's own
    // words, one row per visible camera with the hub's watch pill, and "N to
    // review" into the native Review queue. Adding or pairing a camera needs
    // the runtime's page on the facility computer, so that one action stays
    // a manager-only web hand-off, moved here from More.
    controls: [
      'camera runtime status',
      'per-camera watch status',
      'review from a camera',
      'pull to refresh',
      'add or connect a camera on the web',
      'back',
    ],
    requiredControls: [],
    // The phone decides nothing: state, pill, coverage and counts are
    // buildCameraHub's, mapped by a pure module that carries no identity,
    // connection type, address or credential; the phone's .strict() schema
    // refuses any that ever appeared.
    backendSources: [
      'apps/mobile/src/lib/api/cameras.ts',
      'apps/mobile/src/lib/api/web-handoff.ts',
      'apps/web/app/api/mobile/cameras/route.ts',
      'apps/web/lib/mobile/cameras.ts',
      'apps/web/lib/mobile/cameras-load.ts',
      'apps/web/lib/cameras/camera-hub.ts',
      'apps/web/lib/cameras/helper-copy.ts',
    ],
    capability: 'web_handoff gates the add-a-camera hand-off; the status read is ungated',
    roles: ['staff', 'admin'],
    offline:
      'no durable status snapshot; stale in-memory query data may remain read-only; polling pauses off-screen and the hand-off needs a connection',
    qaEvidence: [
      'apps/mobile/src/features/cameras/__tests__/cameras-screen.test.tsx',
      'apps/mobile/src/features/cameras/__tests__/cameras-route.test.tsx',
      'apps/mobile/src/features/cameras/__tests__/presentation.test.ts',
      'apps/mobile/src/features/more/__tests__/more-screen.test.tsx',
      'apps/mobile/src/lib/api/__tests__/cameras.test.ts',
      'apps/mobile/src/lib/query/__tests__/invalidation.test.ts',
      'apps/web/lib/mobile/__tests__/cameras.test.ts',
      'apps/web/lib/mobile/__tests__/cameras-load.test.ts',
      'apps/web/app/api/mobile/cameras/__tests__/route.test.ts',
      'apps/web/lib/cameras/__tests__/helper-copy.test.ts',
    ],
    state: 'complete',
  },
  {
    key: 'camera-setup',
    routes: ['apps/mobile/app/camera-setup.tsx'],
    controls: [
      'choose facility computer',
      'camera discovery',
      'local camera login',
      'fresh local preview',
      'room selection',
      'draw watched area',
      'monitoring acknowledgement',
      'idempotent save',
      'cancel and resume',
    ],
    requiredControls: [],
    backendSources: [
      'apps/mobile/src/lib/api/phone-camera-setup.ts',
      'apps/mobile/src/lib/api/phone-camera-local.ts',
      'apps/mobile/src/features/camera-setup/setup-controller.ts',
      'apps/mobile/modules/phone-camera-setup/ios/Core/PinnedSetupTransport.swift',
      'apps/web/app/api/mobile/cameras/setup-sessions/route.ts',
      'apps/web/app/api/mobile/cameras/setup-sessions/[id]/route.ts',
    ],
    capability:
      'iOS 18+ native module, manager permission and default-off CAMERA_PHONE_SETUP_ENABLED; no bootstrap key is added',
    roles: ['owner', 'manager'],
    offline:
      'Setup requires cloud coordination and local Wi-Fi; backgrounding closes local access. Only an expiring retry nonce is stored in SecureStore, scoped to the user and organization.',
    qaEvidence: [
      'apps/mobile/src/features/camera-setup/__tests__/setup-controller.test.ts',
      'apps/mobile/src/features/camera-setup/__tests__/watched-area.test.ts',
      'apps/mobile/modules/phone-camera-setup/tests/PinnedSetupTests.swift',
    ],
    state: 'complete',
  },
  {
    key: 'help',
    routes: ['apps/mobile/app/help.tsx'],
    // Help & privacy (spec 2026-09-02, sub-project E2): static, no server.
    // The privacy posture is the web readme page's counsel-reviewed text,
    // copied verbatim into a copy module and pinned by a test.
    controls: [
      'how it works',
      'privacy posture',
      'read the full privacy policy',
      'email support',
      'report a problem',
      'app version',
      'back',
    ],
    requiredControls: [],
    backendSources: ['apps/mobile/src/features/help/copy.ts'],
    capability: null,
    roles: ['staff', 'admin'],
    offline:
      'fully local; the policy link and the mail actions open other apps and say so when they cannot',
    qaEvidence: [
      'apps/mobile/src/features/help/__tests__/copy.test.ts',
      'apps/mobile/src/features/help/__tests__/help-screen.test.tsx',
      'apps/mobile/src/features/help/__tests__/help-route.test.tsx',
      'apps/mobile/src/features/settings/__tests__/settings-screen.test.tsx',
    ],
    state: 'complete',
  },
];

export const nativeParityGates = [
  {
    key: 'phone-camera-setup',
    state: 'device-acceptance-required',
    reason:
      'Implementation remains disabled until signed iOS and Desktop builds pass physical permission, firewall, live camera, save, cancellation and sleep/restart acceptance. the team is away from the camera; PM-532 and PM-546 remain open.',
  },
  {
    key: 'account-deletion',
    state: 'operator-approval-required',
    reason:
      'The confirmed request flow is built but disabled. Request storage is applied and tested, ' +
      'and personal-data erasure, ownership, billing, retention and completion notices still ' +
      'need a reviewed fulfilment process..',
  },
  {
    key: 'native-capture',
    state: 'complete',
    reason:
      'Expo camera, picker, file, image, and network adapters are approved, installed, and consumed by the Scan tab.',
  },
  {
    key: 'invoice-intake',
    state: 'complete',
    reason: 'Native document and photo intake reads an invoice through the same adapter set.',
  },
  {
    key: 'database-contracts',
    state: 'complete',
    reason:
      'The owner approved the tenant-safe device-token contract on 2026-08-12. Registration ' +
      'rebinds a physical token atomically and authenticated sign-out unregisters only the ' +
      "current user. Review decisions are native behind review_decision, through the web's " +
      'own decision RPCs (conditional state transitions, no ledger claim).',
  },
  {
    key: 'store-release',
    state: 'device-acceptance-required',
    reason:
      'Relevant merges automatically build and upload signed store artifacts; TestFlight waits ' +
      'for valid Apple processing and is independent of Play credentials, while a missing Play service account retains the signed ' +
      'AAB and fails explicitly. Physical-device acceptance (real camera, ' +
      'real photo library, offline flush, store install) is still owed by a human. ' +
      'See apps/mobile/e2e/README.md.',
  },
  {
    key: 'native-observability',
    state: 'complete',
    reason:
      'Privacy-filtered native Sentry is installed and initialized; it reports nothing without a DSN and scrubs capture paths, tokens and addresses from every event.',
  },
];
