import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/lib/env';
import {
  mobileContinuePath,
  mobileWebDestinationAllowed,
  mobileWebTarget,
  mobileWebWorkspaceDecision,
  signMobileWebHandoff,
  verifyMobileWebHandoff,
} from '../web-handoff';

describe('mobile web handoff', () => {
  beforeEach(() => {
    vi.stubEnv('MOBILE_WEB_HANDOFF_SECRET', 'test-mobile-web-handoff-secret');
    resetEnvCache();
  });

  it('allows only known internal destinations', () => {
    expect(mobileWebTarget('settings-members')).toBe('/settings?tab=members');
    expect(mobileWebTarget('locations')).toBe('/locations');
    expect(mobileWebTarget('inventory')).toBe('/inventory');
    // Nothing on the handheld ever asked for the import page or the AI-usage
    // page (the Profile tile reads /api/ai-usage directly), so neither is a
    // hand-off target any more.
    expect(mobileWebTarget('inventory-import')).toBeNull();
    expect(mobileWebTarget('settings-ai-usage')).toBeNull();
    expect(mobileWebTarget('room-qr')).toBeNull();
    // The invoice web pages were deleted, so their destinations are no longer
    // addressable — mobile asking for one gets nothing, not a 404 hand-off.
    expect(mobileWebTarget('invoices')).toBeNull();
    expect(mobileWebTarget('invoices-upload')).toBeNull();
    expect(mobileWebTarget('invoice', '11111111-1111-4111-8111-111111111111')).toBeNull();
    expect(mobileWebTarget('inventory', '11111111-1111-4111-8111-111111111111')).toBeNull();
    expect(mobileWebTarget('https://evil.example')).toBeNull();
    expect(mobileWebTarget('../settings')).toBeNull();
    expect(mobileWebTarget('constructor')).toBeNull();
    expect(mobileWebTarget('toString')).toBeNull();
  });

  it('allows staff only into destinations they can actually use', () => {
    expect(mobileWebDestinationAllowed('inventory', 'staff')).toBe(true);
    expect(mobileWebDestinationAllowed('inventory-review', 'staff')).toBe(true);
    expect(mobileWebDestinationAllowed('settings-ai-usage', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('settings-ai-usage', 'manager')).toBe(false);
    expect(mobileWebDestinationAllowed('invoices-upload', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('invoice', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('inventory-import', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('inventory-import', 'manager')).toBe(false);
    expect(mobileWebDestinationAllowed('settings-notifications', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('locations', 'staff')).toBe(false);
    expect(mobileWebDestinationAllowed('locations', 'manager')).toBe(true);
  });

  it('signs a short-lived assertion bound to user, workspace, and destination', () => {
    const token = signMobileWebHandoff(
      {
        userId: 'user-1',
        organizationId: 'org-1',
        destination: 'camera',
        resourceId: null,
      },
      { now: 1_000 },
    );

    expect(mobileContinuePath(token)).toBe(`/mobile-continue?token=${encodeURIComponent(token)}`);
    expect(verifyMobileWebHandoff(token, { now: 1_001 })).toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
      destination: 'camera',
      resourceId: null,
      issuedAt: 1_000,
      expiresAt: 1_600,
    });
    expect(verifyMobileWebHandoff(token, { now: 1_601 })).toBeNull();
    expect(verifyMobileWebHandoff(`${token}tampered`, { now: 1_001 })).toBeNull();
  });

  it('requires login and blocks either a different browser user or tenant', () => {
    const assertion = {
      userId: 'user-1',
      organizationId: 'org-1',
      destination: 'camera',
      resourceId: null,
      issuedAt: 1_000,
      expiresAt: 1_600,
    } as const;

    expect(mobileWebWorkspaceDecision(null, assertion)).toBe('login');
    expect(
      mobileWebWorkspaceDecision({ userId: 'user-2', organizationId: 'org-1' }, assertion),
    ).toBe('mismatch');
    expect(
      mobileWebWorkspaceDecision({ userId: 'user-1', organizationId: 'org-2' }, assertion),
    ).toBe('mismatch');
    expect(
      mobileWebWorkspaceDecision({ userId: 'user-1', organizationId: 'org-1' }, assertion),
    ).toBe('continue');
  });
});
