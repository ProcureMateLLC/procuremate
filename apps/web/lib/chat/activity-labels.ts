/**
 * Plain-language labels for what Argus is doing mid-turn, and for what it did
 * once the turn is over.
 *
 * Two things live here because they answer the same question ("what did it
 * actually do?") at different tenses, and splitting them invited the drift this
 * module exists to prevent:
 *
 *  - `activityLabel` — present tense, shown while a tool is running.
 *  - `readTraceLabel` — past tense, shown under the finished answer, built from
 *    the `readSummary` the turn already persists.
 *
 * Previously the present-tense map lived inline in `mate-conversation.tsx` and
 * covered 9 of 19 read tools and none of the writes, so `rebalance-check` — the
 * buy-vs-move decision that is the point of the product — rendered as the
 * generic "Working…". The accompanying test asserts every registered tool has an
 * entry, so a new tool cannot ship unlabelled.
 *
 * Labels deliberately never name a tool, a capability, or an id: the system
 * prompt forbids exposing internal names to the user, and this is the one place
 * that rule could leak through the UI instead of through the model.
 */

/** Present tense, for the in-flight indicator. Keyed by tool name. */
const ACTIVITY: Record<string, string> = {
  // ── reads ────────────────────────────────────────────────────────────────
  'list-low-stock': 'Checking what needs attention…',
  'list-active-recs': 'Reviewing savings recommendations…',
  'list-pending-invoices': 'Checking pending invoices…',
  'list-recent-activity': 'Reading recent activity…',
  'savings-summary': 'Tallying available savings…',
  'find-feature': 'Finding that in ProcureMate…',
  'search-inventory': 'Searching inventory…',
  'items-in-location': 'Looking through that room…',
  'timeline-activity': 'Checking who did what…',
  'rebalance-check': 'Working out buy vs. move…',
  'item-prices': 'Looking up prices…',
  'should-i-buy': 'Weighing up the timing…',
  'savings-realized': 'Adding up realized savings…',
  'savings-trend': 'Charting the savings trend…',
  'reorder-plan': 'Planning what to order…',
  'explain-rec': 'Reading the recommendation…',
  'biggest-opportunity': 'Finding the biggest savings…',
  'review-invoice': 'Reading the invoice…',
  'list-vendors': 'Looking up vendors…',
  'list-memories': 'Checking what I remember…',
  'list-deliveries': "Checking what's waiting to be checked in…",
  'list-buildings': 'Listing your buildings…',
  'list-rooms': 'Listing your rooms…',
  'room-qr-link': "Fetching the room's QR link…",
  'list-team': 'Checking the team…',
  'list-open-requests': 'Checking open supply requests…',

  // ── writes (staged, not applied — the card is the confirmation) ──────────
  remember: 'Making a note…',
  'add-building': 'Preparing the new building…',
  'rename-building': 'Preparing the rename…',
  'remove-building': 'Preparing the removal…',
  'set-building-address': 'Preparing the delivery address…',
  'add-room': 'Preparing the new room…',
  'rename-room': 'Preparing the rename…',
  'remove-room': 'Preparing the removal…',
  'change-member-role': 'Preparing the role change…',
  'remove-member': 'Preparing the removal…',
  'revoke-invitation': 'Preparing to revoke the invite…',
  'create-request': 'Preparing the supply request…',
  'approve-request': 'Preparing the approval…',
  'deny-request': 'Preparing the denial…',
  'mark-request-sent': 'Preparing to mark it sent…',
  'buy-instead-of-request': 'Preparing the buy-instead…',
  forget: 'Dropping that note…',
  'add-inventory': 'Preparing the items to add…',
  'adjust-quantity': 'Preparing the count change…',
  'move-stock': 'Preparing the transfer…',
  'soft-remove-item': 'Preparing the removal…',
  'snooze-rec': 'Preparing to snooze it…',
  'unsnooze-rec': 'Preparing to wake it up…',
  'dismiss-rec': 'Preparing to dismiss it…',
  'accept-rec': 'Preparing the vendor switch…',
  'set-optimization-mode': 'Preparing the setting change…',
  'confirm-invoice': 'Preparing the invoice lines…',
  'add-vendor': 'Preparing the new vendor…',
  'remove-vendor': 'Preparing the vendor removal…',
  'edit-inventory': 'Preparing the correction…',
  'find-savings': 'Preparing a price search…',
  'file-intake': 'Reading the file…',
  // Action-envelope writes (lib/chat/actions). The phone carries the same
  // strings character for character — change both or neither.
  'invite-teammate': 'Preparing the invite…',
  'check-in-delivery': 'Preparing the check-in…',
  'list-removed-items': 'Checking removed items…',
  'list-recent-count-changes': 'Checking recent count changes…',
  'find-duplicate-items': 'Looking for duplicate items…',
  'restore-item': 'Preparing the restore…',
  'undo-count-change': 'Preparing the undo…',
  'merge-duplicate-items': 'Preparing the merge…',
  'relocate-items': 'Preparing the move…',
  'set-item-targets': 'Preparing the target levels…',
  'seed-recommended-targets': 'Preparing the recommended targets…',
  'record-usage-volume': 'Preparing the usage volume…',
  'edit-vendor': 'Preparing the vendor edit…',
  'remove-vendor-price': 'Preparing the price removal…',
  'list-cameras': 'Checking your cameras…',
  'list-camera-reviews': 'Checking what needs review…',
  'pause-camera': 'Preparing to pause the camera…',
  'resume-camera': 'Preparing to resume the camera…',
  'remove-camera': 'Preparing the camera removal…',
  'dismiss-camera-review': 'Preparing to dismiss it…',
  'dismiss-all-camera-reviews': 'Preparing to clear the queue…',
  'list-approved-orders': 'Checking approved orders…',
  'list-reorder-proposals': 'Checking target level suggestions…',
  'list-retailer-connections': 'Checking your stores…',
  'mark-rec-purchased': 'Preparing the purchase record…',
  'accept-reorder-threshold': 'Preparing the new target level…',
  'reject-reorder-threshold': 'Preparing to turn the suggestion down…',
  'place-order': 'Preparing the order…',
  'reports-overview': 'Reading the reports…',
  'item-intelligence': 'Checking item evidence…',
};

/** Past tense, for the trace under a finished answer. Reads only. */
const READ_TRACE: Record<string, string> = {
  'list-low-stock': 'Checked what needs attention',
  'list-active-recs': 'Reviewed recommendations',
  'list-pending-invoices': 'Checked pending invoices',
  'list-recent-activity': 'Read recent activity',
  'savings-summary': 'Tallied savings',
  'find-feature': 'Found the product page',
  'search-inventory': 'Searched inventory',
  'items-in-location': 'Listed a room',
  'timeline-activity': 'Checked the activity log',
  'rebalance-check': 'Worked out buy vs. move',
  'item-prices': 'Looked up prices',
  'should-i-buy': 'Weighed up the timing',
  'savings-realized': 'Added up realized savings',
  'savings-trend': 'Read the savings trend',
  'reorder-plan': 'Planned the reorder',
  'explain-rec': 'Read a recommendation',
  'biggest-opportunity': 'Ranked savings opportunities',
  'review-invoice': 'Read the invoice',
  'list-vendors': 'Looked up vendors',
  'list-memories': 'Checked my notes',
  'list-deliveries': 'Checked pending deliveries',
  'list-buildings': 'Listed buildings',
  'list-rooms': 'Listed rooms',
  'room-qr-link': 'Fetched the room QR link',
  'list-team': 'Checked the team',
  'list-open-requests': 'Checked open requests',
  'list-removed-items': 'Checked removed items',
  'list-recent-count-changes': 'Checked recent count changes',
  'find-duplicate-items': 'Looked for duplicate items',
  'list-cameras': 'Checked your cameras',
  'list-camera-reviews': 'Checked what needs review',
  'list-approved-orders': 'Checked approved orders',
  'list-reorder-proposals': 'Checked target level suggestions',
  'list-retailer-connections': 'Checked your stores',
  'reports-overview': 'Read the reports',
  'item-intelligence': 'Checked item evidence',
};

/** What Argus is doing right now. Falls back to a neutral, honest default. */
export function activityLabel(tool: string): string {
  return ACTIVITY[tool] ?? 'Working…';
}

/**
 * Past-tense label for a read that ran this turn, or null for anything without
 * one (writes, or an unknown tool). Returning null rather than a placeholder
 * keeps the trace honest: it lists only work we can actually name.
 */
export function readTraceLabel(tool: string): string | null {
  return READ_TRACE[tool] ?? null;
}

/**
 * The de-duplicated trace line for a finished turn, in the order the tools
 * first ran. Empty when nothing nameable ran, so the caller renders nothing
 * rather than an empty rule.
 */
export function buildReadTrace(readSummary: readonly { tool: string }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { tool } of readSummary) {
    const label = readTraceLabel(tool);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

/** Exported for the drift test — not part of the rendering API. */
export const ACTIVITY_LABEL_KEYS = Object.keys(ACTIVITY);
export const READ_TRACE_KEYS = Object.keys(READ_TRACE);
