import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';

const {
  createClientMock,
  getUserMock,
  userLookupMock,
  adminLookupMock,
  loadDesktopReleaseMock,
  redirectMock,
  onboardingMock,
  userMock,
  orgMock,
  existingRoomsMock,
  envMock,
} = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  existingRoomsMock: vi.fn(),
  getUserMock: vi.fn(),
  userLookupMock: vi.fn(),
  adminLookupMock: vi.fn(),
  loadDesktopReleaseMock: vi.fn(),
  redirectMock: vi.fn(),
  onboardingMock: vi.fn(),
  userMock: {
    id: 'user-1',
    email: 'preview@example.com',
    user_metadata: {},
  },
  orgMock: {
    onboarding_status: 'pending',
    plan: 'starter',
    billing_status: 'active',
    trial_ends_at: null as string | null,
    has_payment_method: false,
  },
  envMock: { CAMERA_PREVIEW_EMAILS: 'preview@example.com', BILLING_ENFORCEMENT_ENABLED: 'false' },
}));

/** The env that makes camera clip reading configured (`cloudRecognitionReady`). */
const RECOGNITION = {
  GEMINI_API_KEY: 'test-key',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
};

vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: vi.fn(() => {
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      maybeSingle: adminLookupMock,
    };
    return { from: () => query };
  }),
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => envMock,
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: vi.fn() }));
vi.mock('@/lib/desktop-release', () => ({ loadDesktopRelease: loadDesktopReleaseMock }));
vi.mock('@/components/onboarding/location-onboarding', () => ({
  LocationOnboarding: (props: unknown) => {
    onboardingMock(props);
    return <div>Location onboarding</div>;
  },
}));

import OnboardingPage from '../page';

describe('OnboardingPage camera access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existingRoomsMock.mockResolvedValue({ data: null, error: null });
    orgMock.trial_ends_at = null;
    userMock.user_metadata = {};
    orgMock.onboarding_status = 'pending';
    orgMock.billing_status = 'active';
    orgMock.plan = 'starter';
    envMock.BILLING_ENFORCEMENT_ENABLED = 'false';
    // The camera policy module keeps this object, so clear reading's keys in place.
    for (const key of [...Object.keys(RECOGNITION), 'CAMERA_CLIP_EGRESS_ORGANIZATION_IDS']) {
      Reflect.deleteProperty(envMock, key);
    }
    loadDesktopReleaseMock.mockResolvedValue({
      status: 'available',
      release: { tagName: 'desktop-v1.1.62', version: '1.1.62' },
    });
    redirectMock.mockImplementation((path: string) => {
      throw new Error(`redirect:${path}`);
    });
    adminLookupMock.mockRejectedValue(
      new Error('service-role fallback should not run in this test'),
    );
    userLookupMock.mockResolvedValue({
      data: { organization_id: 'org-1', organizations: orgMock },
      error: null,
    });
    getUserMock.mockResolvedValue({ data: { user: userMock }, error: null });

    const query = {
      select: vi.fn(),
      eq: vi.fn(),
      is: vi.fn(),
      maybeSingle: userLookupMock,
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.is.mockReturnValue(query);

    const roomQuery = {
      select: () => roomQuery,
      eq: () => roomQuery,
      limit: () => roomQuery,
      maybeSingle: existingRoomsMock,
    };
    createClientMock.mockResolvedValue({
      auth: {
        getUser: getUserMock,
      },
      from: vi.fn((table: string) => (table === 'rooms' ? roomQuery : query)),
    });
  });

  it('reuses an assisted workspace instead of restarting its structure', async () => {
    existingRoomsMock.mockResolvedValue({ data: { id: 'existing-room' }, error: null });
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/dashboard',
    );
    expect(onboardingMock).not.toHaveBeenCalled();
  });
  it('gives a cardless new Starter trial a working camera setup entry', async () => {
    orgMock.billing_status = 'trialing';
    orgMock.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'connect', trialOnly: true, reading: 'not_configured' },
      }),
    );
  });

  it('treats a user with no workspace yet as the cardless trial it is about to create', async () => {
    userLookupMock.mockResolvedValue({ data: null, error: null });
    adminLookupMock.mockResolvedValue({ data: null, error: null });
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'connect', trialOnly: true, reading: 'not_configured' },
      }),
    );
  });

  // The setup card's Reading line agrees with what the Cameras page will say.
  it('tells a new signup its camera is not on the clip allowlist yet', async () => {
    Object.assign(envMock, RECOGNITION, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-1' });
    userLookupMock.mockResolvedValue({ data: null, error: null });
    adminLookupMock.mockResolvedValue({ data: null, error: null });
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'connect', trialOnly: true, reading: 'workspace_not_authorized' },
      }),
    );
  });

  it.each([
    ['listed', 'org-1', 'on'],
    ['not listed', 'org-other', 'workspace_not_authorized'],
  ] as const)(
    'reads an existing workspace %s on the clip allowlist the way the Cameras page does',
    async (_case, allowlist, reading) => {
      Object.assign(envMock, RECOGNITION, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: allowlist });
      orgMock.billing_status = 'trialing';
      orgMock.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
      render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
      expect(onboardingMock).toHaveBeenCalledWith(
        expect.objectContaining({ camera: { offer: 'connect', trialOnly: true, reading } }),
      );
    },
  );

  it('says reading is not configured for a new signup when the deployment has no reader', async () => {
    userLookupMock.mockResolvedValue({ data: null, error: null });
    adminLookupMock.mockResolvedValue({ data: null, error: null });
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'connect', trialOnly: true, reading: 'not_configured' },
      }),
    );
  });

  it('does not promise a trial camera before a Desktop that can run it is published', async () => {
    orgMock.billing_status = 'trialing';
    orgMock.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
    loadDesktopReleaseMock.mockResolvedValue({
      status: 'available',
      release: { tagName: 'desktop-v1.1.61', version: '1.1.61' },
    });
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'desktop_pending', trialOnly: true, reading: 'not_configured' },
      }),
    );
  });

  it.each([
    ['published', '1.1.62', 'ask_support'],
    ['not yet published', '1.1.61', 'desktop_pending'],
  ] as const)(
    'gives a trial customer outside the setup rollout the next step support can keep when the trial Desktop is %s',
    async (_case, version, offer) => {
      userMock.email = 'new-customer@example.test';
      orgMock.billing_status = 'trialing';
      orgMock.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
      loadDesktopReleaseMock.mockResolvedValue({
        status: 'available',
        release: { tagName: `desktop-v${version}`, version },
      });
      try {
        render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
      } finally {
        userMock.email = 'preview@example.com';
      }
      expect(onboardingMock).toHaveBeenCalledWith(
        expect.objectContaining({ camera: { offer, trialOnly: true, reading: 'not_configured' } }),
      );
    },
  );

  it('says it could not check when the Desktop release lookup fails', async () => {
    orgMock.billing_status = 'trialing';
    orgMock.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
    loadDesktopReleaseMock.mockResolvedValue({ status: 'unavailable', reason: 'forbidden' });
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'desktop_unknown', trialOnly: true, reading: 'not_configured' },
      }),
    );
  });

  it.each([
    ['an expired trial', new Date(Date.now() - 1000).toISOString()],
    ['invalid trial dates', 'not-a-date'],
  ])('sends Starter with %s to plan review, even with a card on file', async (_case, endsAt) => {
    orgMock.billing_status = 'trialing';
    orgMock.trial_ends_at = endsAt;
    orgMock.has_payment_method = true;
    try {
      render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    } finally {
      orgMock.has_payment_method = false;
    }
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'plan_required', trialOnly: false, reading: 'not_configured' },
      }),
    );
  });

  it('never calls a Pro allowance a trial camera once the trial has ended', async () => {
    orgMock.plan = 'pro';
    orgMock.billing_status = 'trialing';
    orgMock.trial_ends_at = new Date(Date.now() - 1000).toISOString();
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'connect', trialOnly: false, reading: 'not_configured' },
      }),
    );
  });
  it('does not redirect an existing account to login when verification is unavailable', async () => {
    getUserMock.mockResolvedValue({
      data: { user: null },
      error: new AuthRetryableFetchError('Unavailable', 503),
    });
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      name: 'SessionUnavailableError',
    });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(userLookupMock).not.toHaveBeenCalled();
  });

  it('does not start a new workspace when both account lookups are unavailable', async () => {
    const outage = { data: null, error: { code: 'PGRST000', message: 'Database unavailable' } };
    userLookupMock.mockResolvedValue(outage);
    adminLookupMock.mockResolvedValue(outage);
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      name: 'SessionUnavailableError',
    });
    expect(onboardingMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('preserves the verified-user fallback when RLS cannot read the existing workspace', async () => {
    orgMock.onboarding_status = 'complete';
    userLookupMock.mockResolvedValue({ data: null, error: { code: '42P17' } });
    adminLookupMock.mockResolvedValue({
      data: { organization_id: 'org-1', organizations: orgMock },
      error: null,
    });
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/dashboard',
    );
  });

  it('still directs a confirmed rejected session to login', async () => {
    getUserMock.mockResolvedValue({
      data: { user: null },
      error: new AuthApiError('Invalid JWT', 401, 'bad_jwt'),
    });
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/login',
    );
  });

  it('renders the flow for a Starter workspace outside its trial', async () => {
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Location onboarding')).toBeInTheDocument();
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: { offer: 'plan_required', trialOnly: false, reading: 'not_configured' },
      }),
    );
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('preserves Pro interest without enabling camera entitlements', async () => {
    render(await OnboardingPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
    expect(onboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedPlan: 'pro',
        camera: { offer: 'plan_required', trialOnly: false, reading: 'not_configured' },
      }),
    );
  });

  it('restores the email signup choice when confirmation has no query string', async () => {
    userMock.user_metadata = { signup_plan: 'pro' };
    render(await OnboardingPage({ searchParams: Promise.resolve({}) }));
    expect(onboardingMock).toHaveBeenCalledWith(expect.objectContaining({ selectedPlan: 'pro' }));
  });

  it('prefers the new selection over saved signup interest and routes completed accounts to billing', async () => {
    userMock.user_metadata = { signup_plan: 'pro' };
    orgMock.onboarding_status = 'complete';
    await expect(
      OnboardingPage({ searchParams: Promise.resolve({ plan: 'starter' }) }),
    ).rejects.toThrow('redirect:/settings?tab=billing&plan=starter');
  });

  it('ignores invalid plan interest and keeps the normal completed-account destination', async () => {
    userMock.user_metadata = { signup_plan: 'enterprise' };
    orgMock.onboarding_status = 'complete';
    await expect(
      OnboardingPage({ searchParams: Promise.resolve({ plan: '//evil.test' }) }),
    ).rejects.toThrow('redirect:/dashboard');
  });

  it('does not reopen an obsolete signup choice for an established account', async () => {
    userMock.user_metadata = { signup_plan: 'starter' };
    orgMock.onboarding_status = 'complete';
    await expect(OnboardingPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/dashboard',
    );
  });

  it('keeps an expired account’s selected plan through the billing lock', async () => {
    orgMock.onboarding_status = 'complete';
    orgMock.billing_status = 'locked';
    envMock.BILLING_ENFORCEMENT_ENABLED = 'true';
    await expect(
      OnboardingPage({ searchParams: Promise.resolve({ plan: 'pro' }) }),
    ).rejects.toThrow('redirect:/billing/locked?plan=pro');
  });
});
