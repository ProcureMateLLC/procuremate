import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

/**
 * PM-641: the app shell used to mount the camera monitoring notice for every
 * workspace that had not acknowledged it, so a workspace with no camera met a
 * blocking camera poster on its first dashboard visit. The notice now lives in
 * the camera journey only; the shell must neither render it nor read its flag.
 */
const { readSignageAcknowledgmentMock } = vi.hoisted(() => ({
  readSignageAcknowledgmentMock: vi.fn().mockResolvedValue({ acknowledged: false, current: false }),
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));
vi.mock('next/navigation', () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: vi.fn().mockResolvedValue({
    userId: 'owner-1',
    organizationId: 'org-1',
    organizationName: 'Harbor House',
    role: 'owner',
    email: 'owner@harbor.example',
    vertical: 'homeless_shelter',
  }),
}));
vi.mock('@/lib/supabase/server', () => {
  const orgBilling = {
    billing_status: 'trialing',
    trial_ends_at: null,
    has_payment_method: false,
    plan: 'starter',
  };
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => Promise.resolve({ data: orgBilling, error: null }),
  };
  return { createClient: vi.fn(() => Promise.resolve({ from: () => chain })) };
});
vi.mock('@/lib/env', () => ({ getEnv: () => ({ BILLING_ENFORCEMENT_ENABLED: 'false' }) }));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadReorderBoard: vi.fn().mockResolvedValue({}),
}));
vi.mock('@/lib/buy/reorder-board', () => ({ summarizeReorderBoard: () => ({ attention: 0 }) }));
vi.mock('@/lib/signage/read', () => ({ readSignageAcknowledgment: readSignageAcknowledgmentMock }));
vi.mock('@/lib/tour/read', () => ({ loadTourCompleted: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  restockAccessForSession: vi.fn().mockResolvedValue(false),
}));
vi.mock('@/lib/ai-credit/balance-load', () => ({
  loadCreditState: vi.fn().mockResolvedValue({
    pctUsed: 0,
    blocked: false,
    purchasedRemainingMicros: 0,
  }),
}));
vi.mock('@/lib/billing/trial-banner', () => ({ resolveTrialBanner: () => null }));
vi.mock('@/components/buy/restock-access', () => ({
  RestockAccessProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/observability/request-id-provider', () => ({
  RequestIdProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/design/app-shell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/design/app-topstrip', () => ({ AppTopstrip: () => null }));
vi.mock('@/components/analytics/identify-user', () => ({ IdentifyUser: () => null }));
vi.mock('@/components/billing/trial-banner', () => ({ TrialBanner: () => null }));
vi.mock('@/components/settings/ai-credit-banner', () => ({ AiCreditBanner: () => null }));

import AppLayout from '../layout';

afterEach(() => {
  cleanup();
});

describe('app shell and the camera monitoring notice (PM-641)', () => {
  it('gives a workspace without cameras no notice on its first dashboard visit', async () => {
    render(await AppLayout({ children: <p>Home</p> }));

    expect(screen.getByText('Home')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/post your monitoring notice/i)).toBeNull();
    expect(screen.queryByText(/area monitored/i)).toBeNull();
    // The flag is read only by the camera pages now.
    expect(readSignageAcknowledgmentMock).not.toHaveBeenCalled();
  });
});
