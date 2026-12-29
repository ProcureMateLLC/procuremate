import { describe, expect, it } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { MOBILE_SERVER_CAPABILITIES, buildMobileBootstrap } from '../bootstrap';

describe('buildMobileBootstrap', () => {
  it('enables only completed mobile workflows at the server capability source', () => {
    expect(MOBILE_SERVER_CAPABILITIES).toEqual({
      review_decision: true,
      atomic_scan_commit: true,
      atomic_receiving: true,
      push_ios: true,
      request_actions: true,
      internal_transfer: true,
      web_handoff: true,
      invoice_approval: true,
      onboarding_capture: true,
      item_edit: true,
    });
    expect(Object.entries(MOBILE_SERVER_CAPABILITIES).filter(([, enabled]) => enabled)).toEqual([
      ['review_decision', true],
      ['atomic_scan_commit', true],
      ['atomic_receiving', true],
      ['push_ios', true],
      ['request_actions', true],
      ['internal_transfer', true],
      ['web_handoff', true],
      ['invoice_approval', true],
      ['onboarding_capture', true],
      ['item_edit', true],
    ]);
  });

  it('uses only server-resolved tenant and capability data', () => {
    expect(
      buildMobileBootstrap({
        userId: 'user-1',
        email: 'alex@example.com',
        displayName: 'Alex Stone',
        organizationId: 'org-1',
        organizationName: 'Harbor',
        vertical: 'homeless_shelter',
        role: 'staff',
        onboarding: { state: 'ready', organizationId: 'org-1' },
        unreadNotifications: 3,
        now: '2026-07-28T12:00:00.000Z',
      }),
    ).toEqual({
      apiVersion: MOBILE_API_VERSION,
      user: { id: 'user-1', email: 'alex@example.com', displayName: 'Alex Stone' },
      organization: {
        id: 'org-1',
        name: 'Harbor',
        vertical: 'homeless_shelter',
      },
      role: 'staff',
      onboarding: { state: 'ready', organizationId: 'org-1' },
      capabilities: {
        review_decision: true,
        atomic_scan_commit: true,
        atomic_receiving: true,
        push_ios: true,
        request_actions: true,
        internal_transfer: true,
        web_handoff: true,
        invoice_approval: true,
        onboarding_capture: true,
        item_edit: true,
      },
      unreadNotifications: 3,
      serverTime: '2026-07-28T12:00:00.000Z',
    });
  });
});
