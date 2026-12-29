import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { requireSessionMock, redirectMock, getEnvMock, loadCameraHubMock } = vi.hoisted(() => ({
  requireSessionMock: vi.fn(),
  redirectMock: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
  getEnvMock: vi.fn(),
  loadCameraHubMock: vi.fn(),
}));

vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: vi
    .fn()
    .mockResolvedValue({ allowed: true, capacity: 1, allocated: 0, message: '' }),
}));
vi.mock('@/lib/desktop-release', () => ({
  loadDesktopRelease: vi.fn().mockResolvedValue({ status: 'unpublished' }),
}));

vi.mock('@/lib/auth/session', () => ({ requireSession: requireSessionMock }));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.1.12',
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
  },
}));
// The page reads the hub model (is a camera runtime heartbeating?) so the wizard can say
// "get Desktop" vs "open setup on the facility computer". Neither the cookie-bound
// Supabase client nor the hub load is under test here — the access gate is.
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(() => Promise.resolve({})) }));
vi.mock('@/lib/cameras/camera-hub-load', () => ({ loadCameraHub: loadCameraHubMock }));
vi.mock('@/lib/signage/read', () => ({
  readSignageAcknowledgment: vi.fn().mockResolvedValue({ acknowledged: true, current: true }),
}));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('../_components/camera-connect-wizard', () => ({
  CameraConnectWizard: ({
    slotsFull,
    trialCamera,
  }: {
    slotsFull?: { trial: boolean } | null;
    trialCamera?: boolean;
  }) => (
    <div>
      Camera runtime handoff
      {slotsFull === undefined ? ' (no notice prop)' : ` notice:${JSON.stringify(slotsFull)}`}
      {` trialCamera:${String(trialCamera)}`}
    </div>
  ),
}));

import CameraConnectPage from '../page';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { loadDesktopRelease } from '@/lib/desktop-release';

/** An admin session; `email` is what the preview allowlist is checked against. */
function admin(email = 'boss@acme.org') {
  return { userId: 'owner-1', organizationId: 'org-1', role: 'owner' as const, email };
}

beforeEach(() => {
  getEnvMock.mockReturnValue({ CAMERA_PREVIEW_EMAILS: 'boss@acme.org' });
  loadCameraHubMock.mockResolvedValue({
    helper: {
      state: 'not_installed',
      agentId: null,
      version: null,
      lastHeartbeatAt: null,
      nextAction: null,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CameraConnectPage access', () => {
  it('offers Starter an explicit Pro upgrade before installing a camera runtime', async () => {
    requireSessionMock.mockResolvedValue(admin());
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: false,
      capacity: 0,
      allocated: 0,
      trialEndsAt: null,
      message: 'Review plans',
    });
    render(await CameraConnectPage());
    expect(screen.getByRole('link', { name: 'View plans' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
    expect(screen.queryByText(/camera runtime handoff/i)).toBeNull();
    expect(loadCameraHubMock).not.toHaveBeenCalled();
  });
  it('keeps a trial customer outside the preview list on the rollout gate (WS13-D13)', async () => {
    // The trial grants the camera allowance, not setup: that opens with the
    // rollout switch or the preview list, exactly as for Pro.
    requireSessionMock.mockResolvedValue(admin('new-customer@example.test'));
    vi.mocked(loadCameraPlanAccess).mockResolvedValue({
      allowed: true,
      capacity: 1,
      allocated: 0,
      trialEndsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      message: '',
    });
    render(await CameraConnectPage());
    expect(
      screen.getByRole('heading', { name: /camera setup isn’t switched on for you yet/i }),
    ).toBeTruthy();
    expect(screen.queryByText(/camera runtime handoff/i)).toBeNull();
    vi.mocked(loadCameraPlanAccess).mockResolvedValue({
      allowed: true,
      capacity: 1,
      allocated: 0,
      trialEndsAt: null,
      message: '',
    });
  });
  it('redirects staff to the read-only camera hub', async () => {
    requireSessionMock.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role: 'staff',
      email: 'boss@acme.org',
    });
    await expect(CameraConnectPage()).rejects.toThrow('redirect:/camera');
    expect(redirectMock).toHaveBeenCalledWith('/camera');
  });

  it.each(['owner', 'manager'] as const)('renders setup for an allowlisted %s', async (role) => {
    requireSessionMock.mockResolvedValue({ ...admin(), role });
    render(await CameraConnectPage());
    expect(screen.getByText(/camera runtime handoff/i)).toBeTruthy();
  });

  it('explains the rollout gate to an admin outside the allowlist instead of bouncing', async () => {
    // A user arriving from an existing standalone Helper used to be
    // silently dumped on the hub with no idea why setup vanished.
    requireSessionMock.mockResolvedValue(admin('someone@else.org'));
    render(await CameraConnectPage());
    expect(
      screen.getByRole('heading', { name: /camera setup isn’t switched on for you yet/i }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /back to cameras/i })).toHaveAttribute(
      'href',
      '/camera',
    );
    // A real next step: setup is switched on per workspace, and support does it.
    expect(screen.getByText(/workspace by workspace/i)).toBeTruthy();
    const address = screen.getByRole('link', { name: 'support@procuremateai.com' });
    expect(address.getAttribute('href')).toMatch(/^mailto:support@procuremateai\.com/);
    expect(screen.getByText(/connect your camera with you/i)).toBeTruthy();
    // Browser capture was retired, so the page must not offer it as the fallback.
    expect(screen.queryByText(/webcam|this device|guided shelf snapshots/i)).toBeNull();
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/camera runtime handoff/i)).toBeNull();
  });

  it('opens trial setup for a listed person without reading the Desktop release', async () => {
    // Onboarding waits for the published Desktop, but a Release B candidate under
    // QA comes through here; activation refuses an older Helper itself.
    requireSessionMock.mockResolvedValue(admin());
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: true,
      capacity: 1,
      allocated: 0,
      trialEndsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      message: '',
    });
    render(await CameraConnectPage());
    expect(screen.getByText(/camera runtime handoff/i)).toBeTruthy();
    expect(loadDesktopRelease).not.toHaveBeenCalled();
  });

  it('explains the rollout gate when no allowlist is configured', async () => {
    getEnvMock.mockReturnValue({ CAMERA_PREVIEW_EMAILS: undefined });
    requireSessionMock.mockResolvedValue(admin());
    render(await CameraConnectPage());
    expect(
      screen.getByRole('heading', { name: /camera setup isn’t switched on for you yet/i }),
    ).toBeTruthy();
    expect(screen.queryByText(/camera runtime handoff/i)).toBeNull();
  });

  it.each([
    [{ capacity: 1, allocated: 1, trialEndsAt: null }, 'notice:{"trial":false}'],
    [{ capacity: 1, allocated: 1, trialEndsAt: '2026-11-01T00:00:00Z' }, 'notice:{"trial":true}'],
    [{ capacity: 1, allocated: 0, trialEndsAt: null }, 'notice:null'],
  ])('tells the wizard when every camera slot is in use: %j', async (slots, notice) => {
    requireSessionMock.mockResolvedValue(admin());
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: true,
      message: '',
      ...slots,
    });
    render(await CameraConnectPage());
    expect(screen.getByText(/camera runtime handoff/i)).toHaveTextContent(notice);
  });

  // Separate from the notice: a slot can look free when the page loads and
  // still be refused at Start watching, which must then speak to the trial.
  it.each([
    [{ capacity: 1, allocated: 0, trialEndsAt: '2026-11-01T00:00:00Z' }, 'trialCamera:true'],
    [{ capacity: 1, allocated: 0, trialEndsAt: null }, 'trialCamera:false'],
  ])('tells the wizard whether the camera is the trial’s: %j', async (slots, trial) => {
    requireSessionMock.mockResolvedValue(admin());
    vi.mocked(loadCameraPlanAccess).mockResolvedValueOnce({
      allowed: true,
      message: '',
      ...slots,
    });
    render(await CameraConnectPage());
    expect(screen.getByText(/camera runtime handoff/i)).toHaveTextContent(trial);
  });

  it('still opens camera setup, without the notice, when the allowance read fails', async () => {
    requireSessionMock.mockResolvedValue(admin());
    vi.mocked(loadCameraPlanAccess).mockRejectedValueOnce(
      new Error('Camera allowance is temporarily unavailable'),
    );
    render(await CameraConnectPage());
    expect(screen.getByText(/camera runtime handoff/i)).toHaveTextContent('notice:null');
    expect(screen.getByText(/camera runtime handoff/i)).toHaveTextContent('trialCamera:false');
  });
});
