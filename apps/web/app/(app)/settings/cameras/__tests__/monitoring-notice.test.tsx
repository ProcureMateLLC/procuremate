import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

/**
 * PM-641: Camera settings shows the monitoring notice once a camera is past
 * setup, a Helper is linked, or the person can start setup from the page — and
 * nothing otherwise. The hub itself is not under test here.
 */
const {
  requireSessionMock,
  readSignageAcknowledgmentMock,
  loadCameraHubMock,
  cameraAccessMock,
  planAccessMock,
} = vi.hoisted(() => ({
  requireSessionMock: vi.fn(),
  readSignageAcknowledgmentMock: vi.fn(),
  loadCameraHubMock: vi.fn(),
  cameraAccessMock: vi.fn(),
  planAccessMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ requireSession: requireSessionMock }));
vi.mock('@/lib/camera/preview-access', () => ({ cameraAccessForSession: cameraAccessMock }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: planAccessMock }));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.3.0',
    hostedInferenceEnabled: true,
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(() => Promise.resolve({})) }));
vi.mock('@/lib/cameras/autonomous-mode-load', () => ({
  loadAutonomousMode: () => Promise.resolve({ enabled: false }),
}));
vi.mock('@/components/camera/autonomous-mode-card', () => ({ AutonomousModeCard: () => null }));
vi.mock('@/lib/cameras/camera-hub-load', () => ({ loadCameraHub: loadCameraHubMock }));
vi.mock('@/lib/cameras/starting-stock-load', () => ({
  loadCountedCameraRooms: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('@/lib/signage/read', () => ({ readSignageAcknowledgment: readSignageAcknowledgmentMock }));
vi.mock('@/components/camera/camera-inventory-refresh', () => ({
  CameraInventoryRefresh: () => null,
}));
vi.mock('@/components/camera/camera-plan-callout', () => ({ CameraPlanCallout: () => null }));
vi.mock('../../../camera/_components/camera-monitoring-hub', () => ({
  CameraMonitoringHub: () => <div>Camera hub</div>,
}));

import CameraSettingsPage from '../page';

function session(role: 'owner' | 'manager' | 'staff') {
  return {
    userId: `${role}-1`,
    organizationId: 'org-1',
    organizationName: 'Maple Park',
    role,
    email: `${role}@acme.org`,
    vertical: 'nursing_home' as const,
  };
}

function hubWith(
  cameras: { state: string; connectionType: string }[],
  helpers: { agentId: string }[] = [],
) {
  return { cameras, helpers };
}

const linkedHelper = { agentId: '11111111-1111-4111-8111-111111111111' };

async function renderPage() {
  render(await CameraSettingsPage());
}

function expectNoNotice() {
  expect(screen.getByText('Camera hub')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Post your monitoring notice' })).toBeNull();
  expect(screen.queryByRole('link', { name: /print notice/i })).toBeNull();
}

beforeEach(() => {
  requireSessionMock.mockResolvedValue(session('owner'));
  readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: false, current: false });
  // Default: camera setup is NOT switched on for this person, so only a camera
  // or a linked Helper puts the page in the camera journey.
  cameraAccessMock.mockResolvedValue(false);
  planAccessMock.mockResolvedValue({ allowed: true, capacity: 1, allocated: 0 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Camera settings monitoring notice (PM-641)', () => {
  it('shows nothing to a workspace with no camera, no Helper and no way to start setup', async () => {
    loadCameraHubMock.mockResolvedValue(hubWith([]));
    await renderPage();
    expectNoNotice();
  });

  it('shows nothing while the only camera is still being set up and no Helper is linked', async () => {
    loadCameraHubMock.mockResolvedValue(
      hubWith([{ state: 'needs_setup', connectionType: 'rtsp' }]),
    );
    await renderPage();
    expectNoNotice();
  });

  it('asks an owner with a linked Helper and no cameras yet, before Desktop setup starts', async () => {
    loadCameraHubMock.mockResolvedValue(hubWith([], [linkedHelper]));
    await renderPage();

    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('asks an owner who can start camera setup from this page', async () => {
    cameraAccessMock.mockResolvedValue(true);
    loadCameraHubMock.mockResolvedValue(hubWith([]));
    await renderPage();

    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
  });

  it('stays quiet when the plan does not allow cameras, even with setup switched on', async () => {
    cameraAccessMock.mockResolvedValue(true);
    planAccessMock.mockResolvedValue({ allowed: false, capacity: 0, allocated: 0 });
    loadCameraHubMock.mockResolvedValue(hubWith([]));
    await renderPage();
    expectNoNotice();
  });

  it('does not treat staff as able to start setup', async () => {
    requireSessionMock.mockResolvedValue(session('staff'));
    cameraAccessMock.mockResolvedValue(true);
    loadCameraHubMock.mockResolvedValue(hubWith([]));
    await renderPage();
    expectNoNotice();
  });

  it.each(['owner', 'manager'] as const)(
    'asks a %s to acknowledge once a camera is watching and nobody has',
    async (role) => {
      requireSessionMock.mockResolvedValue(session(role));
      loadCameraHubMock.mockResolvedValue(
        hubWith([{ state: 'monitoring', connectionType: 'rtsp' }]),
      );
      await renderPage();

      expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    },
  );

  it('asks for the notice for a paused camera too: it can watch again on resume', async () => {
    loadCameraHubMock.mockResolvedValue(hubWith([{ state: 'paused', connectionType: 'rtsp' }]));
    await renderPage();

    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
  });

  it('lets staff print the notice without making the posting promise', async () => {
    requireSessionMock.mockResolvedValue(session('staff'));
    loadCameraHubMock.mockResolvedValue(hubWith([{ state: 'monitoring', connectionType: 'rtsp' }]));
    await renderPage();

    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
  });

  it('asks an owner again when the workspace acknowledged an older notice', async () => {
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: true, current: false });
    loadCameraHubMock.mockResolvedValue(hubWith([{ state: 'monitoring', connectionType: 'rtsp' }]));
    await renderPage();

    expect(readSignageAcknowledgmentMock).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(screen.getByRole('heading', { name: 'The monitoring notice changed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('gives staff only the reprint line when the notice changed', async () => {
    requireSessionMock.mockResolvedValue(session('staff'));
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: true, current: false });
    loadCameraHubMock.mockResolvedValue(hubWith([{ state: 'monitoring', connectionType: 'rtsp' }]));
    await renderPage();

    expect(screen.queryByRole('heading', { name: 'The monitoring notice changed' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
  });

  it('keeps the notice re-printable after it is acknowledged', async () => {
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: true, current: true });
    loadCameraHubMock.mockResolvedValue(hubWith([{ state: 'monitoring', connectionType: 'rtsp' }]));
    await renderPage();

    expect(screen.queryByRole('heading', { name: 'Post your monitoring notice' })).toBeNull();
    expect(screen.getByText(/post a monitoring notice where each camera can see it/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
  });
});
