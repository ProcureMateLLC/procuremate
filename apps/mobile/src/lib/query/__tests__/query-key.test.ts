import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';

import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../query-key';

const scope = { userId: 'user-1', organizationId: 'org-1' } as const;

it('includes both authenticated identities in every mobile product query key', () => {
  expect(mobileProductQueryKey(scope, 'today')).toEqual([
    'mobile',
    'product',
    'user-1',
    'org-1',
    'today',
  ]);
  expect(mobileProductQueryKey({ ...scope, userId: 'user-2' }, 'today')).not.toEqual(
    mobileProductQueryKey(scope, 'today'),
  );
  expect(mobileProductQueryKey({ ...scope, organizationId: 'org-2' }, 'today')).not.toEqual(
    mobileProductQueryKey(scope, 'today'),
  );
});

it('preserves typed product-resource segments after the required scope', () => {
  const key = mobileProductQueryKey(scope, 'inventory', { verdict: 'move' } as const);

  expect(key).toEqual(['mobile', 'product', 'user-1', 'org-1', 'inventory', { verdict: 'move' }]);

  const readonlyKey: readonly [
    'mobile',
    'product',
    string,
    string,
    'inventory',
    Readonly<{ verdict: 'move' }>,
  ] = key;
  expect(readonlyKey).toHaveLength(6);
});

it('accepts a ready bootstrap and scopes a product key to its user and organization', () => {
  const bootstrap = {
    apiVersion: MOBILE_API_VERSION,
    user: { id: 'user-1', email: 'alex@example.com' },
    organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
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
    serverTime: '2026-07-31T12:00:00.000Z',
  } as const satisfies MobileBootstrap;
  const readyBootstrap: ReadyMobileBootstrap = bootstrap;

  expect(
    mobileProductQueryKey(
      {
        userId: readyBootstrap.user.id,
        organizationId: readyBootstrap.organization.id,
      },
      'inventory',
    ),
  ).toEqual(['mobile', 'product', 'user-1', 'org-1', 'inventory']);
});
