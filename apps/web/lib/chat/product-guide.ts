import type {
  ChatProductPath,
  FollowUpDestination,
  MobileDestination,
  MobileWebDestination,
  UserRole,
} from '@procuremate/shared-types';

type ProductFeatureAudience = 'everyone' | 'managers';

export interface ProductFeatureDefinition {
  id: string;
  title: string;
  aliases: readonly string[];
  explanation: string;
  instructions: string;
  audience: ProductFeatureAudience;
  path: ChatProductPath;
  mobile:
    | { kind: 'native'; destination: MobileDestination }
    | { kind: 'web_handoff'; destination: MobileWebDestination };
  /**
   * The page sits behind the Restock gate (`requireRestockAccess`): every Buy tab
   * but Receiving, on the web and the phone alike, and the store-linking writes on
   * Settings → Purchasing. A session the gate refuses gets "coming soon" or an
   * upgrade panel there, so the guide must not offer it the page.
   */
  restockGated?: true;
}

export interface ProductGuideContext {
  role: UserRole;
  /**
   * The Restock gate's answer for this session: `requireRestockAccess`'s own
   * refusal sentence ("Restock is coming soon.", "Upgrade to Pro in Settings →
   * Billing …"), or `null` when it admits the session. Left out, the guide cannot
   * tell, so it withholds restock-gated pages — the gate itself fails closed.
   */
  restockRefusal?: string | null;
}

/** Why a restock-gated page is withheld when the caller did not ask the gate. */
const RESTOCK_UNKNOWN_REASON = 'Restock is not open to you yet.';

interface ProductFeatureMatch {
  matched: true;
  feature: {
    id: string;
    title: string;
    explanation: string;
    instructions: string;
    audience: ProductFeatureAudience;
    available: boolean;
    unavailableReason: string | null;
    destination: FollowUpDestination | null;
  };
}

interface ProductFeatureMiss {
  matched: false;
  feature: null;
  suggestions: string[];
}

export type ProductGuideResult = ProductFeatureMatch | ProductFeatureMiss;

const native = (destination: MobileDestination) => ({ kind: 'native' as const, destination });
const handoff = (destination: MobileWebDestination) => ({
  kind: 'web_handoff' as const,
  destination,
});

/**
 * ProcureMate's maintained product map for Argus. Routes live here instead of in
 * the prompt so product navigation is typed, testable, and cannot be invented by
 * the model. Aliases intentionally include the awkward phrases people actually
 * use when they do not know the product's nouns.
 */
export const PRODUCT_FEATURES: readonly ProductFeatureDefinition[] = [
  {
    id: 'qr-counts',
    title: 'Room QR codes',
    aliases: ['qr', 'qr code', 'room code', 'scan a room', 'let people count without logging in'],
    explanation:
      'Room QR codes open a no-login count flow tied to one room, so staff can record what is there without choosing a location.',
    instructions:
      'Choose a room, then open Room QR code to share its link. On the web, the dashboard QR picker also lets you print it.',
    audience: 'managers',
    path: '/dashboard?qr=1',
    mobile: native({ screen: 'track', filter: 'rooms' }),
  },
  {
    id: 'inventory',
    title: 'Inventory',
    aliases: ['inventory', 'stock list', 'items', 'what we have', 'find an item'],
    explanation:
      'Inventory shows every product, its room, count, target level, health, and the shared buy-or-move verdict.',
    instructions: 'Open Inventory, then search or filter by room, building, category, or status.',
    audience: 'everyone',
    path: '/inventory',
    mobile: native({ screen: 'track', filter: 'inventory' }),
  },
  {
    id: 'rooms-buildings',
    title: 'Rooms and buildings',
    aliases: [
      'rooms',
      'buildings',
      'locations',
      'manage rooms',
      'manage buildings',
      'where are rooms',
    ],
    explanation:
      'Rooms are the spine of inventory: each count belongs to a room, and rooms roll up into buildings.',
    instructions:
      'Open Inventory and use the room and building views. Managers can add or edit locations from there.',
    audience: 'everyone',
    path: '/inventory',
    mobile: native({ screen: 'track', filter: 'rooms' }),
  },
  {
    id: 'team-invites',
    title: 'Invite a teammate',
    aliases: [
      'invite',
      'invite user',
      'invite teammate',
      'add staff',
      'add a user',
      'give someone access',
    ],
    explanation:
      'Team invites add a person to this organization with either staff or manager access.',
    instructions: 'Open Team settings, enter their email, choose a role, and send the invite.',
    audience: 'managers',
    path: '/settings?tab=members',
    mobile: handoff('settings-members'),
  },
  {
    id: 'camera-setup',
    title: 'Camera setup',
    aliases: [
      // The page's own name, which is how the Argus prompt refers to it.
      'cameras',
      'camera setup',
      'connect camera',
      'camera helper',
      'pair camera',
      'camera pairing',
      'set up shelf camera',
      // Argus cannot choose what a camera watches (it is drawn on the picture),
      // so it opens this page for it; "Edit watched area" is on each camera here.
      'watched area',
      'camera area',
    ],
    explanation:
      'Camera settings shows what is watching and what needs attention, and lets managers add, pause or remove cameras. Home keeps the live camera views and any detections waiting for review.',
    instructions:
      'Open Settings, choose Cameras, and choose Add camera to connect a network camera through ProcureMate Desktop. If camera setup is not switched on for the workspace yet, that page says how to ask ProcureMate to switch it on.',
    audience: 'managers',
    path: '/camera',
    mobile: handoff('camera'),
  },
  {
    id: 'camera-review',
    title: 'Review camera changes',
    aliases: [
      'camera review',
      'review detections',
      'needs review',
      'approve camera count',
      'approve camera changes',
      'check camera changes',
      // Argus can discard a detection but never approve one — the evidence is a
      // photo it cannot show — so "approve/accept" must land on this screen.
      'review screen',
      'approve detection',
      'accept detection',
      'accept camera count',
      'accept camera changes',
    ],
    explanation:
      'Camera detections stay provisional until the confidence gate auto-applies them or a person reviews the event.',
    instructions:
      'Open Needs review, inspect the evidence and deltas, then approve or reject the event.',
    audience: 'everyone',
    path: '/inventory/review',
    mobile: native({ screen: 'track', filter: 'needs_review' }),
  },
  {
    id: 'receiving',
    title: 'Receiving',
    aliases: [
      'receiving',
      'receive delivery',
      'check in delivery',
      'delivery came',
      'put away shipment',
    ],
    explanation:
      'Receiving checks delivered quantities against expected items and places stock into the correct room.',
    instructions:
      'Open Receiving, choose the delivery or receiving stock, and check it into a room.',
    audience: 'everyone',
    path: '/buy?tab=receiving',
    mobile: native({ screen: 'receiving' }),
  },
  {
    id: 'invoice-upload',
    title: 'Upload an invoice',
    aliases: ['upload invoice', 'scan invoice', 'add invoice', 'invoice photo', 'invoice pdf'],
    explanation:
      'Invoice upload extracts the vendor, totals, and line items for review before anything changes inventory.',
    instructions: 'Open invoice upload, choose a photo or PDF, then review the extracted lines.',
    audience: 'managers',
    path: '/inventory?add=1',
    mobile: native({ screen: 'invoices' }),
  },
  {
    id: 'order-history',
    title: 'Past orders',
    aliases: [
      'past orders',
      'order history',
      'old orders',
      'what did we order',
      'previous purchases',
    ],
    explanation:
      'Past orders shows purchasing status and what has already been ordered or received.',
    instructions: 'Open the Past orders tab on Buy.',
    audience: 'managers',
    path: '/buy?tab=orders',
    mobile: native({ screen: 'buy', filter: 'orders' }),
    restockGated: true,
  },
  {
    id: 'savings',
    title: 'Savings opportunities',
    aliases: ['savings', 'save money', 'cheaper vendor', 'vendor recommendation', 'cost reduction'],
    explanation:
      'Savings opportunities compare verified vendor offers and show the projected annual impact of a switch.',
    instructions: 'Open Buy to review the best available offer for each product.',
    audience: 'managers',
    path: '/buy',
    mobile: native({ screen: 'buy', filter: 'buy' }),
    restockGated: true,
  },
  {
    id: 'reports',
    title: 'Reports',
    // No 'download report' alias: no report offers a download, so that phrase
    // would promise a file this page does not have.
    aliases: [
      'reports',
      'reporting',
      'usage report',
      'spend report',
      'supplier report',
      // The Savings report shows money already saved; the savings entry above is
      // projected switch savings on Buy. These whole phrases outscore its bare
      // 'savings', so asking for the report opens the report.
      'savings report',
      'realized savings',
    ],
    explanation:
      'Reports turn inventory, activity, invoices, and savings into operational summaries.',
    instructions: 'Open Reports, then choose usage, savings, spend, or suppliers.',
    // No Reports screen draws a role line (the route catalog lists every report
    // for staff), and the Pro-only reports fall back to their own upgrade panel.
    audience: 'everyone',
    path: '/timeline?tab=reports',
    mobile: native({ screen: 'reports' }),
  },
  {
    id: 'requests',
    title: 'Supply requests',
    aliases: ['requests', 'supply request', 'ask for supplies', 'staff request', 'request items'],
    explanation:
      'Supply requests let staff ask for items and give managers one place to approve, send, and receive them.',
    instructions: 'Open Requests to create a request or work the waiting queue.',
    audience: 'everyone',
    path: '/requests',
    mobile: native({ screen: 'requests' }),
  },
  {
    id: 'inventory-lists',
    title: 'Inventory imports and exports',
    aliases: ['imports and exports', 'import export', 'spreadsheet tools', 'inventory files'],
    explanation:
      'Inventory lists can export the full stock list or a shopping list as CSV; managers can also import CSV or Excel files with a preview before saving.',
    instructions: 'Open Inventory and choose the + menu for the import and export actions.',
    audience: 'everyone',
    path: '/inventory',
    mobile: handoff('inventory'),
  },
  {
    id: 'inventory-import',
    title: 'Import inventory',
    aliases: ['import', 'csv import', 'excel import', 'upload spreadsheet', 'bulk add inventory'],
    explanation:
      'Inventory import adds many items from a CSV or Excel file and previews matches first.',
    instructions:
      'Open Inventory, choose Import from the + menu, download the sample if needed, choose the file, and review the preview.',
    audience: 'managers',
    path: '/inventory/import',
    // The phone lands on the Inventory page, where Import sits in the + menu;
    // the import page itself is not a hand-off destination.
    mobile: handoff('inventory'),
  },
  {
    id: 'inventory-export',
    title: 'Export inventory',
    aliases: [
      'export',
      'csv export',
      'download inventory',
      'shopping list export',
      'inventory spreadsheet',
    ],
    explanation:
      'Inventory export downloads the full stock list or a running-low shopping list as CSV.',
    instructions: 'Open Inventory, choose the + menu, preview the export, and download it.',
    audience: 'everyone',
    path: '/inventory',
    mobile: handoff('inventory'),
  },
  {
    id: 'par-levels',
    title: 'Target levels',
    aliases: [
      'target level',
      'par',
      'par level',
      'reorder point',
      'minimum stock',
      'when is something low',
      'low threshold',
    ],
    explanation:
      'A target level is how much of one product a room should hold. ProcureMate sums the room target levels inside a building before deciding buy versus move.',
    instructions: 'Open Inventory, choose the item in its room, and edit its target level.',
    audience: 'managers',
    path: '/inventory',
    mobile: handoff('settings-thresholds'),
  },
  {
    id: 'move-stock',
    title: 'Move stock between rooms',
    aliases: ['move', 'move stock', 'transfer inventory', 'rebalance rooms', 'move instead of buy'],
    explanation:
      'Move is recommended when one room is short but another room in the same building has enough surplus to cover it.',
    instructions:
      'Open Move, review the suggested source and destination, then complete the transfer.',
    audience: 'managers',
    path: '/buy?tab=move',
    mobile: native({ screen: 'buy', filter: 'move' }),
    restockGated: true,
  },
  {
    id: 'buy-board',
    title: 'Buy board',
    // The phrases for placing an order live on 'place-order': the phone's Buy
    // screen this opens has no cart.
    aliases: [
      'buy',
      'buy board',
      'what to order',
      'purchase supplies',
      'restock order',
      'buy versus move',
      'buy vs move',
    ],
    explanation:
      'Buy contains only products whose building is net short after ProcureMate checks for a same-building move first.',
    instructions: 'Open Buy to review the quantity and best verified option for each product.',
    audience: 'managers',
    path: '/buy?tab=buy',
    mobile: native({ screen: 'buy', filter: 'buy' }),
    restockGated: true,
  },
  {
    id: 'confidence',
    title: 'Detection confidence',
    aliases: [
      'confidence',
      'detection confidence',
      'why needs review',
      'auto apply',
      'trust camera count',
    ],
    explanation:
      'Confidence is only one safety check. Counts auto-apply only when the evidence, match, unit, room, and organization setting also pass; everything else waits for review.',
    instructions: 'Open Needs review to inspect any event that did not pass every auto-apply gate.',
    audience: 'everyone',
    path: '/inventory/review',
    mobile: native({ screen: 'track', filter: 'needs_review' }),
  },
  {
    id: 'activity',
    title: 'Activity',
    aliases: [
      'activity',
      'timeline',
      'history',
      'who changed inventory',
      'what happened',
      'audit trail',
    ],
    explanation:
      'Activity shows who received, consumed, adjusted, wasted, or moved inventory and when.',
    instructions: 'Open Activity and filter by item, room, person, direction, or date range.',
    audience: 'everyone',
    path: '/timeline',
    mobile: native({ screen: 'timeline' }),
  },
  // ── Pages Argus hands off to ──────────────────────────────────────────────
  // Each is something Argus deliberately does not do itself (link a store, place
  // an order, change who gets alerts, billing, AI credit, workspace details, the
  // posted notice). The writes on the settings pages refuse staff, so those are
  // 'managers'; AI credit is a read every role has, and the notice says why it
  // stays 'managers'. Appended after the older entries so a tie in `matchScore`
  // still resolves to the feature it resolved to before.
  {
    id: 'purchasing-settings',
    title: 'Purchasing settings',
    // Not bare 'purchasing': "how does purchasing work" is a Buy board question.
    aliases: [
      'connect a store',
      'connect store',
      'link a store',
      'link store',
      'unlink store',
      'disconnect store',
      'store account',
      'link amazon',
      'connect amazon',
      'retailer account',
    ],
    explanation:
      'Purchasing is where owners and managers link the store accounts ProcureMate orders from, and set the delivery address for each building.',
    instructions:
      'Open Settings and choose Purchasing at the top, then connect or disconnect a store.',
    audience: 'managers',
    path: '/settings/purchasing',
    // No hand-off key opens this page, so the phone lands on web Settings, where
    // Purchasing sits in the header of every tab — the Vendors tab is the
    // nearest in subject.
    mobile: handoff('settings-vendors'),
    restockGated: true,
  },
  {
    id: 'place-order',
    title: 'Place an order',
    aliases: ['place an order', 'place order', 'checkout', 'shopping cart'],
    explanation:
      'Orders are placed from the cart on the Buy board, on the web, through a store account an owner or manager linked in Settings → Purchasing. Argus can prepare an order for one product from a linked store; nothing is bought until you confirm its card.',
    instructions:
      'On the Buy board, add the items to the cart and check out, or ask Argus to order one product and confirm the card it prepares. The phone app has no cart, so on the phone this opens ProcureMate on the web: choose Restock from its menu.',
    audience: 'managers',
    path: '/buy?tab=buy',
    // The phone's Buy screen has no cart, and no hand-off key opens web Buy, so
    // the phone opens web Inventory — Restock, with the cart, is in its menu.
    mobile: handoff('inventory'),
    restockGated: true,
  },
  {
    id: 'notification-settings',
    title: 'Notification settings',
    // Not bare 'notifications' or 'alerts': those are questions about a person's
    // own feed (the bell, the phone's Notifications screen), which every role has.
    aliases: [
      'notification settings',
      // The Argus prompt's own "Settings → Notifications".
      'settings notifications',
      'notification rules',
      'email alerts',
      'low stock emails',
      'low stock alerts',
      'camera offline emails',
      'camera offline alerts',
      'daily summary',
      'stop emails',
    ],
    explanation:
      'Notification settings show which alerts the whole team gets: low stock, camera offline, review queue, and the daily summary. Each one applies to everyone in the workspace.',
    instructions:
      'Open Settings and choose Notifications to switch team alerts on or off, then save your changes.',
    audience: 'managers',
    path: '/settings/notifications',
    mobile: handoff('settings-notifications'),
  },
  {
    id: 'billing',
    title: 'Billing and plan',
    aliases: [
      'billing',
      'subscription',
      'upgrade to pro',
      'pro plan',
      'change plan',
      'payment method',
      'update card',
      'credit card',
    ],
    explanation:
      'Billing shows the workspace plan, the trial or payment status, and the card on file. Owners and managers change the plan or payment details there.',
    instructions: 'Open Settings and choose the Billing tab.',
    audience: 'managers',
    path: '/settings?tab=billing',
    mobile: handoff('settings-billing'),
  },
  {
    id: 'ai-credit',
    title: 'AI credit',
    aliases: [
      'ai credit',
      'ai credits',
      'ai usage',
      // Whole phrase, so it outscores the inventory 'usage report' alias.
      'ai usage report',
      'buy ai credit',
      'more ai credit',
      'add ai credit',
      'ai model',
      'model tier',
    ],
    explanation:
      'AI credit is the monthly allowance everything that uses AI draws from: Argus, invoice scanning, camera and photo counts, and price research. When it runs out, AI pauses until next month or until credit is added.',
    instructions:
      'Open AI credit from the account menu to see this month’s usage. Owners and managers can add credit or choose and save the AI model tier there, on the web.',
    // Seeing usage is open to every role: the account menu's AI credit link and
    // this page draw no role line, and the phone's Profile shows it to everyone.
    audience: 'everyone',
    path: '/settings/ai-usage',
    // The phone shows this month's usage on Profile (it reads /api/ai-usage);
    // adding credit and changing the model stay on the web, and the AI-usage
    // page was withdrawn as a hand-off target.
    mobile: native({ screen: 'profile' }),
  },
  {
    id: 'workspace-settings',
    title: 'Workspace settings',
    aliases: [
      'workspace settings',
      'workspace details',
      'workspace name',
      'rename workspace',
      'rename organization',
      'organization name',
      'facility name',
      'business address',
      'tax id',
      'hub building',
    ],
    explanation:
      "Workspace settings hold the workspace's name, address, tax ID and capacity, and which building is the hub that supply requests go to.",
    instructions:
      'Open Settings and choose the Workspace tab to edit these details, then save your changes.',
    audience: 'managers',
    path: '/settings?tab=workspace',
    // No hand-off key opens the Workspace tab, so the phone lands on web
    // Settings, where Workspace is the first tab.
    mobile: handoff('settings-members'),
  },
  {
    id: 'monitoring-notice',
    title: 'Monitoring notice',
    aliases: [
      'monitoring notice',
      'camera notice',
      'camera sign',
      'monitoring sign',
      'posting notice',
      'print the notice',
      'surveillance notice',
      'notice pdf',
      'download the notice',
    ],
    explanation:
      'The monitoring notice is a printable sign, worded for your facility type, to post where your cameras can see. Many areas require one; confirm your local rules.',
    instructions:
      'Open Settings and choose the Workspace tab. The Monitoring notice card there opens the sign to print, or downloads it as a PDF.',
    // Staff can print it from the web Workspace tab, but one destination serves
    // both clients and the phone reaches Settings only through a manager-only
    // hand-off, so a staff audience would hand staff on the phone a refusal.
    // Posting the sign is part of camera setup, which is an owner/manager job.
    audience: 'managers',
    // The Workspace tab, not /notice itself: the notice renders outside the app
    // shell with no way back, which is why both links to it open a new tab.
    // Opened in place from Argus (in the installed app there is no back button)
    // it would strand the user on the poster.
    path: '/settings?tab=workspace',
    // No hand-off key opens the Workspace tab, so the phone lands on web
    // Settings, where Workspace is the first tab.
    mobile: handoff('settings-members'),
  },
];

export function findProductFeature(
  query: string,
  context: ProductGuideContext,
): ProductGuideResult {
  const normalized = normalize(query);
  if (!normalized) return miss();

  let best: { feature: ProductFeatureDefinition; score: number } | null = null;
  for (const feature of PRODUCT_FEATURES) {
    const score = Math.max(
      matchScore(normalized, normalize(feature.title)),
      ...feature.aliases.map((alias) => matchScore(normalized, normalize(alias))),
    );
    if (score <= 0 || (best && score <= best.score)) continue;
    best = { feature, score };
  }
  if (!best || best.score < 120) return miss();

  const roleAllowed = best.feature.audience === 'everyone' || context.role !== 'staff';
  const restockRefusal = !best.feature.restockGated
    ? null
    : context.restockRefusal === undefined
      ? RESTOCK_UNKNOWN_REASON
      : context.restockRefusal;
  const available = roleAllowed && restockRefusal === null;
  const unavailableReason = !roleAllowed
    ? 'This action is available to managers. You can still ask Argus to explain how it works.'
    : restockRefusal;

  return {
    matched: true,
    feature: {
      id: best.feature.id,
      title: best.feature.title,
      explanation: best.feature.explanation,
      instructions: best.feature.instructions,
      audience: best.feature.audience,
      available,
      unavailableReason,
      destination: available
        ? {
            kind: 'product',
            path: best.feature.path,
            mobile: best.feature.mobile,
          }
        : null,
    },
  };
}

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('en-US')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchScore(query: string, alias: string): number {
  if (!alias) return 0;
  if (query === alias) return 1_000 + alias.length;
  if (query.includes(alias)) return 500 + alias.split(' ').length * 20 + alias.length;
  const queryTokens = new Set(query.split(' '));
  const aliasTokens = alias.split(' ');
  const matching = aliasTokens.filter((token) => queryTokens.has(token)).length;
  if (matching === aliasTokens.length) return 200 + matching * 20;
  return aliasTokens.length > 1 && matching / aliasTokens.length >= 0.75 ? 120 + matching * 10 : 0;
}

function miss(): ProductFeatureMiss {
  return {
    matched: false,
    feature: null,
    suggestions: ['Inventory', 'Rooms and buildings', 'Buy board', 'Activity'],
  };
}
