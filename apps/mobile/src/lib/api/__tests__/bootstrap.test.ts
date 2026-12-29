import { ALL_VERTICALS, MOBILE_API_VERSION } from '@procuremate/shared-types';

import { mobileBootstrapSchema } from '../bootstrap';

const readyBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: {
    id: 'org-1',
    name: 'Harbor',
    vertical: 'homeless_shelter',
  },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {},
  unreadNotifications: 2,
  serverTime: '2026-07-31T12:00:00.000Z',
};

it('defaults every missing migration-dependent capability to false', () => {
  expect(mobileBootstrapSchema.parse(readyBootstrap).capabilities).toEqual({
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
  });
});

it.each([
  ['top-level', { ...readyBootstrap, unexpected: true }],
  ['user', { ...readyBootstrap, user: { ...readyBootstrap.user, unexpected: true } }],
  [
    'organization',
    {
      ...readyBootstrap,
      organization: { ...readyBootstrap.organization, unexpected: true },
    },
  ],
  [
    'onboarding',
    { ...readyBootstrap, onboarding: { ...readyBootstrap.onboarding, unexpected: true } },
  ],
  [
    'capabilities',
    { ...readyBootstrap, capabilities: { ...readyBootstrap.capabilities, report_export: false } },
  ],
])('rejects an extra %s bootstrap field', (_label, payload) => {
  expect(mobileBootstrapSchema.safeParse(payload).success).toBe(false);
});

it('accepts only the current mobile API version', () => {
  expect(mobileBootstrapSchema.safeParse(readyBootstrap).success).toBe(true);
  for (const apiVersion of [MOBILE_API_VERSION - 1, MOBILE_API_VERSION + 1]) {
    expect(mobileBootstrapSchema.safeParse({ ...readyBootstrap, apiVersion }).success).toBe(false);
  }
});

it('accepts every vertical from the shared source of truth', () => {
  for (const vertical of ALL_VERTICALS) {
    expect(
      mobileBootstrapSchema.safeParse({
        ...readyBootstrap,
        organization: { ...readyBootstrap.organization, vertical },
      }).success,
    ).toBe(true);
  }
});

it('accepts an authenticated user who still needs a workspace', () => {
  expect(
    mobileBootstrapSchema.parse({
      ...readyBootstrap,
      organization: null,
      role: null,
      onboarding: {
        state: 'needs_onboarding',
        user: { id: 'user-1', email: 'alex@example.com' },
      },
    }),
  ).toMatchObject({
    organization: null,
    role: null,
    onboarding: { state: 'needs_onboarding' },
  });
});

it('rejects tenant fields that disagree with onboarding state', () => {
  expect(
    mobileBootstrapSchema.safeParse({
      ...readyBootstrap,
      onboarding: {
        state: 'needs_onboarding',
        user: { id: 'user-1', email: 'alex@example.com' },
      },
    }).success,
  ).toBe(false);
});
