import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as NextNavigation from 'next/navigation';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';

/**
 * PM-641: where camera setup shows the monitoring notice. The page decides the
 * step; the wizard shows it on the plain setup card, holds the `?pair=` leg on
 * it before anything is claimed, and repeats it beside the `?finish=`
 * completion without delaying the hand-back. The automatic legs never show it.
 */
const {
  requireSessionMock,
  readSignageAcknowledgmentMock,
  searchParamsMock,
  replaceCurrentLocationMock,
  fetchMock,
} = vi.hoisted(() => ({
  requireSessionMock: vi.fn(),
  readSignageAcknowledgmentMock: vi.fn(),
  searchParamsMock: vi.fn(() => new URLSearchParams()),
  replaceCurrentLocationMock: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ requireSession: requireSessionMock }));
// Camera setup is switched on for this person (the page's `resolveCameraSetup`
// reads `cameraAccessForEmail`; the session form is kept for older callers).
vi.mock('@/lib/camera/preview-access', () => ({
  cameraAccessForEmail: vi.fn(() => true),
  cameraAccessForSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/desktop-release', () => ({
  loadDesktopRelease: vi.fn().mockResolvedValue({ status: 'unpublished' }),
}));
vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: vi.fn().mockResolvedValue({ allowed: true, capacity: 1, allocated: 0 }),
}));
// Both shapes of the policy, so this file keeps passing whichever way the
// hosted-inference read is spelled; the hub load itself is mocked.
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.3.0',
    hostedInferenceEnabled: true,
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(() => Promise.resolve({})) }));
vi.mock('@/lib/cameras/camera-hub-load', () => ({
  loadCameraHub: vi.fn().mockResolvedValue({
    helper: { state: 'not_installed', version: null },
  }),
}));
vi.mock('@/lib/signage/read', () => ({ readSignageAcknowledgment: readSignageAcknowledgmentMock }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof NextNavigation>()),
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
  useSearchParams: searchParamsMock,
}));
vi.mock('../_components/camera-handoff-navigation', () => ({
  replaceCurrentLocation: replaceCurrentLocationMock,
}));

import CameraConnectPage from '../page';
import {
  CameraConnectWizard,
  type ConnectMonitoringNotice,
} from '../_components/camera-connect-wizard';

const owner = {
  userId: 'owner-1',
  organizationId: 'org-1',
  organizationName: 'Maple Park',
  role: 'owner' as const,
  email: 'boss@acme.org',
  vertical: 'nursing_home' as const,
};

const AGENT = '11111111-1111-4111-8111-111111111111';

function notice(step: ConnectMonitoringNotice['step']): ConnectMonitoringNotice {
  return { step, vertical: 'nursing_home', facilityName: 'Maple Park' };
}

/** A `?finish=` leg whose camera starts (setup, then activate) and hands back. */
function startFinishLeg() {
  const finishToken = '88888888-8888-4888-8888-888888888888';
  window.sessionStorage.setItem(
    'pm-camera-finish-intent',
    JSON.stringify({ token: finishToken, agentId: AGENT, expiresAt: Date.now() + 60_000 }),
  );
  const finish = btoa(
    JSON.stringify({
      agent_id: AGENT,
      camera_id: '22222222-2222-4222-8222-222222222222',
      key: 'mac:AA:BB',
      room_id: '33333333-3333-4333-8333-333333333333',
      monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
      finish_token: finishToken,
      consent_version: CAMERA_CLIP_CONSENT_VERSION,
    }),
  );
  searchParamsMock.mockReturnValue(new URLSearchParams({ finish }));
  fetchMock.mockResolvedValueOnce(okJson({})).mockResolvedValueOnce(okJson({}));
}

function okJson(data: unknown) {
  return { ok: true, json: () => Promise.resolve({ ok: true, data }) };
}

/** The three answers the pair leg needs: claim, assertion, setup. */
function answerPairLeg() {
  fetchMock
    .mockResolvedValueOnce(okJson({ agent_id: AGENT }))
    .mockResolvedValueOnce(okJson({ assertion: 'signed.assertion' }))
    .mockResolvedValueOnce(okJson({ cameras: [], rooms: [] }));
}

beforeEach(() => {
  requireSessionMock.mockResolvedValue(owner);
  searchParamsMock.mockReturnValue(new URLSearchParams());
  fetchMock.mockReset().mockImplementation(() => new Promise(() => undefined));
  replaceCurrentLocationMock.mockClear();
  globalThis.fetch = fetchMock as typeof fetch;
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('camera setup page (PM-641)', () => {
  it('asks an owner who has not acknowledged to post the notice before setup', async () => {
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: false, current: false });
    render(await CameraConnectPage());

    expect(readSignageAcknowledgmentMock).toHaveBeenCalledWith({}, 'org-1');
    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    // The setup card is still there: the notice never blocks setup itself.
    expect(screen.getByRole('heading', { name: 'Get ProcureMate Desktop' })).toBeTruthy();
    // Inline, not a dialog over the page.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks an owner again, before setup, when the workspace acknowledged an older notice', async () => {
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: true, current: false });
    render(await CameraConnectPage());

    expect(screen.getByRole('heading', { name: 'The monitoring notice changed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Get ProcureMate Desktop' })).toBeTruthy();
  });

  it('keeps a reprint reminder once the workspace has acknowledged', async () => {
    readSignageAcknowledgmentMock.mockResolvedValue({ acknowledged: true, current: true });
    render(await CameraConnectPage());

    expect(screen.queryByRole('heading', { name: 'Post your monitoring notice' })).toBeNull();
    expect(screen.getByText(/post a monitoring notice where each camera can see it/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
  });
});

describe('camera setup wizard legs (PM-641)', () => {
  it('shows the step on the plain setup card', () => {
    render(<CameraConnectWizard monitoringNotice={notice('acknowledge')} />);
    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
  });

  it('holds the pair leg on the notice before claiming anything (Desktop tray path)', async () => {
    const user = userEvent.setup();
    searchParamsMock.mockReturnValue(new URLSearchParams({ pair: AGENT }));
    render(<CameraConnectWizard monitoringNotice={notice('acknowledge')} />);

    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
    const continueSetup = screen.getByRole('button', { name: 'Link this computer' });
    // True on all three ?pair= paths, with no timing promise: a first link's
    // camera watches only after finishing setup; a re-link after a revoke (or a
    // "Switch workspace" back to the same workspace) brings back only this
    // workspace's cameras that were watching, paused ones stay paused; a
    // switch to a different workspace carries no cameras over.
    expect(
      screen.getByText(
        /cameras this computer was already watching for this workspace come back on their own after it’s linked; any other camera starts watching when you finish setting it up there/i,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/no camera watches/i)).toBeNull();
    expect(screen.queryByText(/cameras already set up on this computer resume/i)).toBeNull();
    // Nothing claimed or signed while the person reads: no link or assertion can lapse.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replaceCurrentLocationMock).not.toHaveBeenCalled();

    answerPairLeg();
    await user.click(continueSetup);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        '/api/ui/cameras/pair/claim',
        expect.objectContaining({ body: JSON.stringify({ agent_id: AGENT, confirmed: true }) }),
      ),
    );
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('heading', { name: 'Post your monitoring notice' })).toBeNull();
  });

  it('holds the pair leg on a changed notice too, before claiming anything', async () => {
    searchParamsMock.mockReturnValue(new URLSearchParams({ pair: AGENT }));
    render(<CameraConnectWizard monitoringNotice={notice('reacknowledge')} />);

    expect(screen.getByRole('heading', { name: 'The monitoring notice changed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link this computer' })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires explicit linking even after the workspace acknowledged the notice', async () => {
    const user = userEvent.setup();
    searchParamsMock.mockReturnValue(new URLSearchParams({ pair: AGENT }));
    answerPairLeg();
    render(<CameraConnectWizard monitoringNotice={notice('reprint')} />);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/only continue if you just opened/i)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Link this computer' }));
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/ui/cameras/pair/claim',
      expect.objectContaining({ body: JSON.stringify({ agent_id: AGENT, confirmed: true }) }),
    );
    expect(screen.queryByText(/monitoring notice/i)).toBeNull();
  });

  it('never shows the step on the automatic agent_id hand-back', async () => {
    searchParamsMock.mockReturnValue(new URLSearchParams({ agent_id: AGENT }));
    fetchMock
      .mockResolvedValueOnce(okJson({ assertion: 'signed.assertion' }))
      .mockResolvedValueOnce(okJson({ cameras: [], rooms: [] }));
    render(<CameraConnectWizard monitoringNotice={notice('acknowledge')} />);

    expect(screen.queryByRole('button', { name: 'Link this computer' })).toBeNull();
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/monitoring notice/i)).toBeNull();
  });

  it('shows a changed notice beside the finish completion too', async () => {
    startFinishLeg();
    render(<CameraConnectWizard monitoringNotice={notice('reacknowledge')} />);

    expect(
      await screen.findByRole('heading', { name: 'The monitoring notice changed' }),
    ).toBeTruthy();
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalledTimes(1));
  });

  it('adds "Before you go" beside the finish completion without delaying the hand-back', async () => {
    const finishToken = '77777777-7777-4777-8777-777777777777';
    window.sessionStorage.setItem(
      'pm-camera-finish-intent',
      JSON.stringify({ token: finishToken, agentId: AGENT, expiresAt: Date.now() + 60_000 }),
    );
    const finish = btoa(
      JSON.stringify({
        agent_id: AGENT,
        camera_id: '22222222-2222-4222-8222-222222222222',
        key: 'mac:AA:BB',
        room_id: '33333333-3333-4333-8333-333333333333',
        monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
        finish_token: finishToken,
        consent_version: CAMERA_CLIP_CONSENT_VERSION,
      }),
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ finish }));
    fetchMock.mockResolvedValueOnce(okJson({})).mockResolvedValueOnce(okJson({}));
    render(<CameraConnectWizard monitoringNotice={notice('acknowledge')} />);

    // Not during the finish leg's own progress: the camera is still being started.
    expect(screen.queryByRole('heading', { name: /post this notice/i })).toBeNull();

    expect(
      await screen.findByRole('heading', { name: 'Before you go: post this notice' }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /finish camera setup/i })).toBeTruthy();
    // The hand-back still happens straight away, from an effect that can run just
    // after the heading appears.
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/ui/cameras/activate', expect.anything());
  });
});
