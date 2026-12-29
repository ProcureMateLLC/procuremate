import type { FileAction, WriteProposal } from '@procuremate/shared-types';

import { mobileProductQueryKey, type MobileProductQueryScope } from './query-key';

export type MobileInvalidationAction =
  | 'inventory'
  | 'transfer'
  | 'request'
  | 'receiving'
  | 'recommendation'
  | 'notification'
  | 'invoice'
  | 'review'
  | 'order'
  | 'watch'
  | 'camera-setup';

const invalidationFamilies = {
  // A count (a scan commit, a corrected item count, a room recount) refreshes
  // the recount plan too: how fresh a room's last count is changes the moment
  // a count lands, and the Today nudge reads the same freshness.
  inventory: [
    'today',
    'actions',
    'shopping',
    'item-buying',
    'inventory',
    'inventory-item',
    'locations',
    'receiving',
    'receiving-detail',
    'timeline',
    'reports',
    'recount',
  ],
  transfer: [
    'today',
    'actions',
    'shopping',
    'item-buying',
    'inventory',
    'inventory-item',
    'locations',
    'receiving',
    'receiving-detail',
    'timeline',
    'reports',
  ],
  request: ['today', 'requests', 'request', 'notifications', 'timeline', 'inventory', 'locations'],
  // A check-in (receiving) and a purchase recorded on the Buy board
  // (recommendation) change whether the item is on the way, which its store
  // comparison shows: a comparison no screen shows is only marked stale, so
  // the next one opened asks the stores again.
  receiving: [
    'receiving-exceptions',
    'today',
    'receiving',
    'receiving-detail',
    'actions',
    'shopping',
    'item-buying',
    'item-offers',
    'inventory',
    'locations',
    'timeline',
    'reports',
  ],
  recommendation: [
    'today',
    'actions',
    'shopping',
    'item-buying',
    'item-offers',
    'inventory-item',
    'receiving',
    'timeline',
    'reports',
  ],
  notification: ['today', 'notifications'],
  invoice: [
    'today',
    'notifications',
    'invoices',
    'invoice',
    'receiving',
    'actions',
    'shopping',
    'item-buying',
    'inventory',
    'locations',
    'timeline',
    'reports',
  ],
  // A decided review can change the queue count (Today, the badge, each
  // camera's "N to review"), the item it touched, and the timeline — never a
  // room/building rollup or a receipt, so this family stays narrower than
  // inventory's. It also changes what the room's other camera cards offer
  // (`review-extras`: the one-tap add holds back while another reading waits).
  review: [
    'review',
    'review-item',
    'review-extras',
    'today',
    'inventory',
    'inventory-item',
    'notifications',
    'timeline',
    'cameras',
  ],
  // An order sent to a store (the phone's checkout, or Argus placing one):
  // the purchase shows up in Orders and receiving, the item's reorder date
  // counts it as on the way, Buy again and deals change, and an order the
  // store has not confirmed joins "In progress". Store comparisons are not
  // refetched — each live price is a metered call; checkout marks each ordered
  // item on the way in its comparison instead.
  order: [
    'today',
    'actions',
    'shopping',
    'item-buying',
    'inventory-item',
    'receiving',
    'retailer-orders',
    'timeline',
    'reports',
  ],
  // Which stores are watched shows only on the item's buying section.
  watch: ['item-buying'],
  'camera-setup': ['cameras', 'camera-setup', 'locations'],
} as const satisfies Record<MobileInvalidationAction, readonly string[]>;

export function mobileInvalidationPlan(
  scope: MobileProductQueryScope,
  action: MobileInvalidationAction,
) {
  return invalidationFamilies[action].map((segment) => mobileProductQueryKey(scope, segment));
}

export type MobileProposalInvalidationDomain = Extract<
  MobileInvalidationAction,
  'inventory' | 'transfer' | 'recommendation' | 'invoice'
>;

type NonFileProposalTool = Exclude<WriteProposal['tool'], 'file-intake'>;

export type MobileProposalInvalidationInput =
  | Readonly<{ tool: NonFileProposalTool }>
  | Readonly<{ tool: 'file-intake'; selectedActions: readonly FileAction[] }>;

const proposalDomains = {
  'add-inventory': ['inventory'],
  remember: [],
  forget: [],
  'adjust-quantity': ['inventory'],
  'soft-remove-item': ['inventory'],
  'move-stock': ['transfer'],
  'snooze-rec': ['recommendation'],
  'unsnooze-rec': ['recommendation'],
  'dismiss-rec': ['recommendation'],
  'accept-rec': ['recommendation'],
  'set-optimization-mode': ['recommendation'],
  'confirm-invoice': ['invoice', 'inventory'],
  'add-vendor': ['recommendation'],
  'remove-vendor': ['recommendation'],
  'edit-inventory': ['inventory'],
  'find-savings': ['recommendation'],
  // An action envelope is opaque to the phone — `kind` names a server registry
  // entry the phone never dispatches on — so it cannot know which surfaces the
  // write touched. Refresh every family rather than guess and leave one stale:
  // a check-in through Argus must refresh the same exceptions list the native
  // check-in does.
  action: [
    'inventory',
    'transfer',
    'request',
    'receiving',
    'recommendation',
    'notification',
    'invoice',
    'review',
    'order',
    'watch',
    'camera-setup',
  ],
} as const satisfies Record<NonFileProposalTool, readonly MobileInvalidationAction[]>;

function fileIntakeDomains(
  selectedActions: readonly FileAction[],
): MobileProposalInvalidationDomain[] {
  const domains: MobileProposalInvalidationDomain[] = [];
  for (const action of selectedActions) {
    if (action === 'create-invoice' || action === 'save-receipt') domains.push('invoice');
    if (action === 'add-inventory' || action === 'save-receipt') domains.push('inventory');
  }
  return domains;
}

export function mobileProposalInvalidationPlan(
  scope: MobileProductQueryScope,
  input: MobileProposalInvalidationInput,
) {
  const domains =
    input.tool === 'file-intake'
      ? fileIntakeDomains(input.selectedActions)
      : proposalDomains[input.tool];
  const seen = new Set<string>();

  return domains
    .flatMap((domain) => mobileInvalidationPlan(scope, domain))
    .filter((queryKey) => {
      const serialized = JSON.stringify(queryKey);
      if (seen.has(serialized)) return false;
      seen.add(serialized);
      return true;
    });
}
