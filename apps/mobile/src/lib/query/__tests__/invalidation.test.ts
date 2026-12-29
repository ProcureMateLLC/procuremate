import type { WriteProposal } from '@procuremate/shared-types';

import {
  mobileInvalidationPlan,
  mobileProposalInvalidationPlan,
  type MobileInvalidationAction,
  type MobileProposalInvalidationInput,
} from '../invalidation';

const scope = { userId: 'user-1', organizationId: 'org-1' } as const;
const root = ['mobile', 'product', 'user-1', 'org-1'] as const;
const everyFamily = [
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
] as const satisfies readonly MobileInvalidationAction[];

it.each([
  [
    'inventory',
    [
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
  ],
  [
    'transfer',
    [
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
  ],
  [
    'request',
    ['today', 'requests', 'request', 'notifications', 'timeline', 'inventory', 'locations'],
  ],
  [
    'receiving',
    [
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
  ],
  [
    'recommendation',
    [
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
  ],
  ['notification', ['today', 'notifications']],
  [
    'invoice',
    [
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
  ],
  [
    'review',
    [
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
  ],
  [
    'order',
    [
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
  ],
  ['watch', ['item-buying']],
] as const)('returns the exact scoped %s invalidation family', (action, segments) => {
  expect(mobileInvalidationPlan(scope, action)).toEqual(
    segments.map((segment) => [...root, segment]),
  );
});

it.each(everyFamily)('never returns a raw or cross-tenant key for %s', (action) => {
  for (const key of mobileInvalidationPlan(scope, action)) {
    expect(key.slice(0, 4)).toEqual(root);
    expect(key).not.toEqual(['mobile', 'product']);
  }
});

const inventorySegments = [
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
] as const;
const transferSegments = [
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
] as const;
const recommendationSegments = [
  'today',
  'actions',
  'shopping',
  'item-buying',
  'item-offers',
  'inventory-item',
  'receiving',
  'timeline',
  'reports',
] as const;
const invoiceSegments = [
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
] as const;
const invoiceConfirmationSegments = [
  ...invoiceSegments,
  'inventory-item',
  'receiving-detail',
  'recount',
] as const;
const everyFamilySegments = [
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
  'requests',
  'request',
  'notifications',
  'receiving-exceptions',
  'item-offers',
  'invoices',
  'invoice',
  'review',
  'review-item',
  'review-extras',
  'cameras',
  'retailer-orders',
  'camera-setup',
] as const;

type NonFileProposalTool = Exclude<WriteProposal['tool'], 'file-intake'>;

const expectedProposalSegments = {
  'add-inventory': inventorySegments,
  remember: [],
  forget: [],
  'adjust-quantity': inventorySegments,
  'soft-remove-item': inventorySegments,
  'move-stock': transferSegments,
  'snooze-rec': recommendationSegments,
  'unsnooze-rec': recommendationSegments,
  'dismiss-rec': recommendationSegments,
  'accept-rec': recommendationSegments,
  'set-optimization-mode': recommendationSegments,
  'confirm-invoice': invoiceConfirmationSegments,
  'add-vendor': recommendationSegments,
  'remove-vendor': recommendationSegments,
  'edit-inventory': inventorySegments,
  'find-savings': recommendationSegments,
  action: everyFamilySegments,
} as const satisfies Record<NonFileProposalTool, readonly string[]>;

it.each(Object.entries(expectedProposalSegments) as [NonFileProposalTool, readonly string[]][])(
  'returns the exact scoped product invalidations for %s proposals',
  (tool, segments) => {
    expect(mobileProposalInvalidationPlan(scope, { tool })).toEqual(
      segments.map((segment) => [...root, segment]),
    );
  },
);

it('refreshes every invalidation family for an opaque action envelope', () => {
  const expected = everyFamily.flatMap((family) => mobileInvalidationPlan(scope, family));
  const plan = mobileProposalInvalidationPlan(scope, { tool: 'action' });
  const serialize = (keys: readonly (readonly string[])[]) =>
    new Set(keys.map((key) => JSON.stringify(key)));

  expect(serialize(plan)).toEqual(serialize(expected));
  expect(serialize(plan).size).toBe(plan.length);
});

it.each([
  [['ignore'], []],
  [['create-invoice'], invoiceSegments],
  [['save-receipt'], invoiceConfirmationSegments],
  [['add-inventory'], inventorySegments],
  [['create-invoice', 'add-inventory'], invoiceConfirmationSegments],
] as const)(
  'derives file-intake invalidations only from the selected actions %j',
  (selectedActions, segments) => {
    expect(mobileProposalInvalidationPlan(scope, { tool: 'file-intake', selectedActions })).toEqual(
      segments.map((segment) => [...root, segment]),
    );
  },
);

it('deduplicates overlapping file-intake effects without widening to a product root', () => {
  const input: MobileProposalInvalidationInput = {
    tool: 'file-intake',
    selectedActions: ['save-receipt', 'add-inventory', 'save-receipt'],
  };
  const plan = mobileProposalInvalidationPlan(scope, input);

  expect(new Set(plan.map((key) => JSON.stringify(key))).size).toBe(plan.length);
  expect(plan).not.toContainEqual(['mobile', 'product']);
  expect(plan.every((key) => key.slice(0, 4).join('/') === root.join('/'))).toBe(true);
});

it('keeps proposal invalidation in the caller scope', () => {
  const otherScope = { userId: 'user-2', organizationId: 'org-2' } as const;

  expect(mobileProposalInvalidationPlan(otherScope, { tool: 'move-stock' })).toEqual(
    transferSegments.map((segment) => ['mobile', 'product', 'user-2', 'org-2', segment]),
  );
});
