import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as NextNavigation from 'next/navigation';

const { confirmMock, replaceCurrentLocationMock, searchParamsMock } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  replaceCurrentLocationMock: vi.fn(),
  searchParamsMock: vi.fn(() => new URLSearchParams()),
}));

vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmMock }));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof NextNavigation>()),
  useSearchParams: searchParamsMock,
}));

vi.mock('../_components/camera-handoff-navigation', () => ({
  replaceCurrentLocation: replaceCurrentLocationMock,
}));

import { CameraConnectWizard } from '../_components/camera-connect-wizard';
import { cameraReconnectSnapshot } from '@/lib/cameras/reassociation';
import {
  CAMERA_PLACEMENT_HEADING,
  CAMERA_PLACEMENT_STEPS,
} from '@/lib/camera/camera-placement-copy';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_CLIP_CONSENT_VERSION,
  CAMERA_CONTINUOUS_VIDEO_NOTE,
} from '@/lib/camera/camera-privacy-copy';

const fetchMock = vi.fn();
beforeEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Object.defineProperty(window, 'procuremateDesktopSetup', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  searchParamsMock.mockReset();
  searchParamsMock.mockReturnValue(new URLSearchParams());
  fetchMock.mockReset();
  confirmMock.mockReset().mockResolvedValue(true);
  replaceCurrentLocationMock.mockClear();
  globalThis.fetch = fetchMock as never;
});

describe('Camera runtime cloud handoff', () => {
  const finishToken = '77777777-7777-4777-8777-777777777777';
  const preparedCamera = {
    agent_id: '11111111-1111-4111-8111-111111111111',
    camera_id: '22222222-2222-4222-8222-222222222222',
    key: 'mac:AA:BB',
    room_id: '33333333-3333-4333-8333-333333333333',
    monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
  };
  const finishSetup = {
    cameras: [{ id: preparedCamera.camera_id, room_id: null }],
    rooms: [{ id: preparedCamera.room_id, name: 'Pantry' }],
  };
  function rememberFinish(kind = 'valid') {
    sessionStorage.setItem(
      'pm-camera-finish-intent',
      JSON.stringify({
        token: kind === 'different-token' ? preparedCamera.camera_id : finishToken,
        agentId: kind === 'wrong-agent' ? preparedCamera.camera_id : preparedCamera.agent_id,
        expiresAt: Date.now() + (kind === 'expired' ? -1 : 60_000),
      }),
    );
  }
  const reconnectSnapshot = (ip: string) =>
    cameraReconnectSnapshot({
      ip_address: ip,
      mac_address: null,
      rtsp_url: null,
      onvif_service_url: null,
      onvif_profile_token: null,
      status: 'discovered',
      room_id: null,
      device_info: { agent_identity: `ip:${ip}` },
    });
  const reconnect = {
    request_id: '55555555-5555-4555-8555-555555555555',
    agent_id: '11111111-1111-4111-8111-111111111111',
    saved_camera_id: '22222222-2222-4222-8222-222222222222',
    candidate_camera_id: '44444444-4444-4444-8444-444444444444',
    token: '33333333-3333-4333-8333-333333333333',
    expected_saved: reconnectSnapshot('192.168.1.1'),
    expected_candidate: reconnectSnapshot('192.168.1.2'),
    local_connection: {
      ip: '192.168.1.2',
      identity_key: 'ip:192.168.1.2',
      mac: null,
      onvif_epr: null,
      rtsp_port: 554,
      rtsp_scheme: 'rtsp',
      rtsp_path: '/stream1',
    },
  };
  function rememberReconnect(kind = 'valid') {
    sessionStorage.setItem(
      'pm-camera-reconnect-intent',
      JSON.stringify({
        token: kind === 'forged' ? reconnect.agent_id : reconnect.token,
        agentId: kind === 'wrong-helper' ? reconnect.saved_camera_id : reconnect.agent_id,
        expiresAt: Date.now() + (kind === 'expired' ? -1 : 60_000),
        cameras: [
          { id: reconnect.saved_camera_id, reconnect_snapshot: reconnect.expected_saved },
          {
            id: reconnect.candidate_camera_id,
            reconnect_snapshot:
              kind === 'changed' ? reconnect.expected_saved : reconnect.expected_candidate,
          },
        ],
      }),
    );
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ reconnect: btoa(JSON.stringify(reconnect)) }),
    );
  }
  it.each(['forged', 'wrong-helper', 'expired', 'changed'])(
    'rejects a %s reconnect callback before writing',
    async (kind) => {
      rememberReconnect(kind);
      render(<CameraConnectWizard />);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        /reopen camera setup|camera details changed/i,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it('replays one confirmed reconnect transaction and returns fresh local setup', async () => {
    rememberReconnect();
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, data: {} }) })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'fresh' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { cameras: [], rooms: [] } }),
      });
    render(<CameraConnectWizard />);
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/ui/cameras/reassociate');
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const sent = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(sent.request_id).toBe(reconnect.request_id);
    expect(sent.token).toBeUndefined();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/activate'))).toBe(false);
  });
  it.each(['forged', 'expired', 'wrong-helper', 'wrong-camera'])(
    'refuses a %s restore callback without a write',
    async (kind) => {
      const agent_id = '11111111-1111-4111-8111-111111111111';
      const camera_id = '22222222-2222-4222-8222-222222222222';
      const token = '33333333-3333-4333-8333-333333333333';
      sessionStorage.setItem(
        'pm-camera-restore-intent',
        JSON.stringify({
          token: kind === 'forged' ? camera_id : token,
          agentId: kind === 'wrong-helper' ? camera_id : agent_id,
          expiresAt: Date.now() + (kind === 'expired' ? -1 : 60_000),
          cameraIds: kind === 'wrong-camera' ? [] : [camera_id],
        }),
      );
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ restore: btoa(JSON.stringify({ agent_id, camera_id, token })) }),
      );
      render(<CameraConnectWizard />);
      expect(await screen.findByRole('alert')).toHaveTextContent(/reopen camera setup/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('restores through the existing admin API and returns a fresh signed setup snapshot', async () => {
    const agent_id = '11111111-1111-4111-8111-111111111111';
    const camera_id = '22222222-2222-4222-8222-222222222222';
    const token = '33333333-3333-4333-8333-333333333333';
    sessionStorage.setItem(
      'pm-camera-restore-intent',
      JSON.stringify({
        token,
        agentId: agent_id,
        expiresAt: Date.now() + 60_000,
        cameraIds: [camera_id],
      }),
    );
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ restore: btoa(JSON.stringify({ agent_id, camera_id, token })) }),
    );
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true }) })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'fresh.assertion' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: { cameras: [{ id: camera_id, dismissed: false }], rooms: [] },
          }),
      });
    render(<CameraConnectWizard />);
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `/api/cameras/${camera_id}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ setup_dismissed: false }),
      }),
    );
    const destination = String(replaceCurrentLocationMock.mock.calls[0]?.[1]);
    const fragment = new URLSearchParams(new URL(destination).hash.slice(1));
    const payload = JSON.parse(
      atob(fragment.get('setup')!.replaceAll('-', '+').replaceAll('_', '/')),
    ) as { cameras: { dismissed: boolean }[] };
    expect(payload.cameras[0]?.dismissed).toBe(false);
    expect(fragment.get('assertion')).toBe('fresh.assertion');
  });
  it('opens setup directly in Desktop using this computer runtime identity', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { getCameraStatus: vi.fn().mockResolvedValue({ agentId, paired: true }) },
    });
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'signed' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { cameras: [], rooms: [] } }),
      });
    render(<CameraConnectWizard />);
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/bridge-session',
      expect.objectContaining({
        body: JSON.stringify({ agent_id: agentId }),
      }),
    );
  });

  it('carries the selected camera into direct watched-area editing', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const cameraId = '22222222-2222-4222-8222-222222222222';
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ agent_id: agentId, edit_camera: cameraId }),
    );
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'signed' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { cameras: [{ id: cameraId }], rooms: [] } }),
      });
    render(<CameraConnectWizard />);
    await waitFor(() => expect(replaceCurrentLocationMock).toHaveBeenCalled());
    const destination = String(replaceCurrentLocationMock.mock.calls[0]?.[1]);
    const encoded = new URLSearchParams(new URL(destination).hash.slice(1)).get('setup')!;
    const payload = JSON.parse(atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))) as {
      edit_camera_id: string;
    };
    expect(payload.edit_camera_id).toBe(cameraId);
  });

  it('does not claim a runtime is online from the desktop marker alone', async () => {
    window.procuremateDesktopSetup = true;
    render(<CameraConnectWizard helper={{ state: 'offline', version: '0.2.0' }} />);
    expect(await screen.findByText(/setup stays inside procuremate desktop/i)).toBeVisible();
    expect(screen.queryByText(/monitoring is online/i)).not.toBeInTheDocument();
  });

  it('recovers an old desktop setup through the desktop download, not the standalone Helper', async () => {
    window.procuremateDesktopSetup = true;
    window.location.hash = 'procuremate-cloud-launch';
    render(<CameraConnectWizard />);
    expect(
      await screen.findByRole('link', { name: /update procuremate desktop/i }),
    ).toHaveAttribute('href', '/desktop');
    expect(screen.queryByRole('link', { name: /legacy helper/i })).not.toBeInTheDocument();
  });
  it('says before setup that every camera slot is in use, without blocking it', () => {
    render(<CameraConnectWizard slotsFull={{ trial: false }} />);

    expect(
      screen.getByRole('heading', { name: 'All your plan’s cameras are in use' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add a camera in Billing' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
    // Setup still serves fixes and moves for cameras already set up.
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toBeInTheDocument();
  });

  it('tells a trial before setup that a second camera needs Pro', () => {
    render(<CameraConnectWizard slotsFull={{ trial: true }} trialCamera />);
    expect(
      screen.getByRole('heading', { name: 'Your trial’s camera is in use' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Review billing' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toBeInTheDocument();
  });

  it('shows no allowance notice while a slot is free', () => {
    render(<CameraConnectWizard slotsFull={null} />);
    expect(screen.queryByText(/cameras are in use/i)).toBeNull();
  });

  it('sends a new browser-side installation to ProcureMate Desktop', () => {
    render(<CameraConnectWizard />);

    expect(screen.getByRole('heading', { name: /set up camera monitoring/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(screen.queryByRole('link', { name: /open camera setup/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /camera helper/i })).toBeNull();
    expect(screen.getByText(/new installations use procuremate desktop/i)).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists the Helper’s own placement checks before setup starts', () => {
    render(<CameraConnectWizard />);

    const checklist = screen.getByRole('region', { name: CAMERA_PLACEMENT_HEADING });
    expect(within(checklist).getByRole('heading', { name: 'Before you set up' })).toBeVisible();
    const steps = within(checklist).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent)).toEqual(
      CAMERA_PLACEMENT_STEPS.map((sentence, index) => `${index + 1}${sentence}`),
    );
  });

  describe('a computer linked to another workspace (WS7-T10)', () => {
    const AGENT = '11111111-1111-4111-8111-111111111111';
    const FORGED = '99999999-9999-4999-8999-999999999999';
    function refusedAs(agentId: string) {
      searchParamsMock.mockReturnValue(new URLSearchParams({ agent_id: agentId }));
      fetchMock.mockResolvedValue({
        ok: false,
        status: 409,
        json: () =>
          Promise.resolve({
            ok: false,
            error: {
              code: 'wrong_workspace',
              message: 'This camera runtime belongs to another workspace.',
            },
          }),
      });
    }
    function desktop(
      status: Record<string, unknown> | null,
      overrides: Record<string, unknown> = {},
    ) {
      const api = {
        getCameraStatus: status
          ? vi.fn().mockResolvedValue(status)
          : vi.fn().mockRejectedValue(new Error('gone')),
        switchCameraWorkspace: vi.fn().mockResolvedValue({
          paired: false,
          relinkReason: 'workspace_switch',
        }),
        openCameraSetup: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      };
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
      return api;
    }

    it('offers one Switch when this computer’s own runtime is the one refused', async () => {
      refusedAs(AGENT);
      const api = desktop({ paired: true, agentId: AGENT });
      render(<CameraConnectWizard workspaceName="Acme" />);

      expect(await screen.findByText('This computer belongs to another workspace')).toBeTruthy();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Switch it to Acme to set up cameras here.',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Switch to Acme' }));
      await waitFor(() => expect(api.openCameraSetup).toHaveBeenCalledOnce());
      expect(api.switchCameraWorkspace).toHaveBeenCalledOnce();
      expect(screen.queryByRole('link', { name: /open camera setup/i })).toBeNull();
      expect(screen.queryByRole('link', { name: /get the latest desktop app/i })).toBeNull();
    });

    it.each([
      [
        'a forged link naming another runtime',
        { paired: true, agentId: FORGED },
        'This setup link names a camera runtime that isn’t the one on this computer',
      ],
      [
        'a link reaching a computer that is not linked yet',
        { paired: false },
        'Camera monitoring on this computer isn’t linked to a workspace yet.',
      ],
    ])('never says to switch for %s', async (_case, status, sentence) => {
      // Desktop reports what it runs, and it is not the refused runtime: telling the
      // person to switch would unlink a computer that may be linked correctly.
      refusedAs(AGENT);
      const api = desktop(status);
      render(<CameraConnectWizard workspaceName="Acme" />);

      expect(await screen.findByText('This setup link is out of date')).toBeTruthy();
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(sentence);
      expect(alert).toHaveTextContent('Open camera setup again from Cameras on this computer');
      expect(alert.textContent).not.toMatch(/switch workspace/i);
      expect(screen.queryByRole('button', { name: /switch to/i })).toBeNull();
      expect(api.switchCameraWorkspace).not.toHaveBeenCalled();
      expect(screen.getByRole('link', { name: /cameras/i })).toHaveAttribute('href', '/camera');
    });

    it.each([
      ['an older Desktop that reports no runtime id', { paired: true }],
      ['a runtime status it cannot read', null],
    ])('gives only instructions for %s', async (_case, status) => {
      refusedAs(AGENT);
      const api = desktop(status);
      render(<CameraConnectWizard workspaceName="Acme" />);

      expect(await screen.findByText('This computer belongs to another workspace')).toBeTruthy();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'In ProcureMate, open Settings > Cameras and choose Switch workspace',
      );
      expect(screen.queryByRole('button', { name: /switch to/i })).toBeNull();
      expect(api.switchCameraWorkspace).not.toHaveBeenCalled();
    });

    it('keeps the screen as it was when the person cancels Desktop’s confirmation', async () => {
      refusedAs(AGENT);
      // Desktop answers its own Cancel with the unchanged, still-linked status.
      const api = desktop(
        { paired: true, agentId: AGENT },
        {
          switchCameraWorkspace: vi.fn().mockResolvedValue({ paired: true, agentId: AGENT }),
        },
      );
      render(<CameraConnectWizard workspaceName="Acme" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Acme' }));

      await waitFor(() => expect(api.switchCameraWorkspace).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Switch to Acme' })).not.toBeDisabled(),
      );
      expect(api.openCameraSetup).not.toHaveBeenCalled();
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });

    it('says the computer is still linked elsewhere when the switch is refused', async () => {
      refusedAs(AGENT);
      desktop(
        { paired: true, agentId: AGENT },
        {
          switchCameraWorkspace: vi
            .fn()
            .mockRejectedValue(new Error('workspace_switch_refused:pending_evidence')),
        },
      );
      render(<CameraConnectWizard workspaceName="Acme" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Acme' }));
      expect(
        await screen.findByText(/This computer is still linked to the other workspace/),
      ).toBeTruthy();
    });

    it('tells a browser to switch on the Helper computer, with no dead-end buttons', async () => {
      refusedAs(AGENT);
      render(
        <CameraConnectWizard
          workspaceName="Acme"
          helper={{ state: 'online', version: '0.3.19' }}
        />,
      );

      expect(await screen.findByText('This computer belongs to another workspace')).toBeTruthy();
      // Desktop runs the Helper headless: Switch workspace lives in Settings > Cameras.
      expect(screen.getByRole('alert')).toHaveTextContent(
        'In ProcureMate Desktop on that computer, open Settings > Cameras and choose Switch workspace',
      );
      expect(screen.getByRole('alert').textContent).not.toMatch(/Camera Helper window/);
      expect(screen.queryByRole('link', { name: /open camera setup/i })).toBeNull();
      expect(screen.queryByRole('link', { name: /get the latest desktop app/i })).toBeNull();
      expect(screen.getByRole('link', { name: /cameras/i })).toHaveAttribute('href', '/camera');
    });
  });

  it('detects built-in setup from the trusted preload without a query parameter', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {},
    });

    render(<CameraConnectWizard helper={{ state: 'online', version: '0.1.31' }} />);

    expect(await screen.findByRole('heading', { name: /set up camera monitoring/i })).toBeTruthy();
    expect(screen.getByText(/setup stays inside procuremate desktop/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /open camera setup/i })).toHaveAttribute(
      'href',
      'http://127.0.0.1:47615/setup#procuremate-cloud-launch',
    );
    expect(screen.getByRole('link', { name: /get the latest desktop app/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('detects the marker-only Desktop setup window without exposing the full API', async () => {
    Object.defineProperty(window, 'procuremateDesktopSetup', {
      configurable: true,
      value: true,
    });

    render(<CameraConnectWizard helper={{ state: 'online', version: '0.1.31' }} />);

    expect(await screen.findByText(/setup stays inside procuremate desktop/i)).toBeTruthy();
    expect(window.electronAPI).toBeUndefined();
    expect(screen.getByRole('link', { name: /open camera setup/i })).toHaveAttribute(
      'href',
      'http://127.0.0.1:47615/setup#procuremate-cloud-launch',
    );
  });

  it('ignores a spoofed desktop query parameter in a normal browser', async () => {
    searchParamsMock.mockReturnValue(new URLSearchParams({ desktop: '1' }));

    render(<CameraConnectWizard />);

    expect(await screen.findByRole('heading', { name: /set up camera monitoring/i })).toBeTruthy();
    expect(screen.queryByText(/setup stays inside procuremate desktop/i)).toBeNull();
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
  });

  it('sends an existing standalone Helper to Desktop after a failed launch', async () => {
    const user = userEvent.setup();
    render(<CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />);

    await user.click(screen.getByRole('link', { name: /open camera setup/i }));

    expect(screen.getByRole('status')).toHaveTextContent(
      /if an existing standalone helper sent you back here/i,
    );
    expect(screen.queryByRole('link', { name: /legacy helper migration update/i })).toBeNull();
    expect(screen.getByRole('link', { name: /get the latest desktop app/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
  });

  it('tells the user an online Helper must be opened from its own computer', () => {
    render(<CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />);

    expect(screen.getByText(/camera runtime is online \(v0\.1\.29\)/i)).toBeTruthy();
    expect(screen.getByText(/camera runtime is online.*facility computer/i)).toBeTruthy();
    // Still a same-tab loopback navigation (#606) — no probing, no new tab.
    const helperLink = screen.getByRole('link', { name: /open camera setup/i });
    expect(helperLink).toHaveAttribute(
      'href',
      'http://127.0.0.1:47615/setup#procuremate-cloud-launch',
    );
    expect(helperLink).not.toHaveAttribute('target');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains a failed local launch when the user lands back here moments later', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />,
    );
    await user.click(screen.getByRole('link', { name: /open camera setup/i }));
    unmount();

    // The browser showed its own "can't connect" page and the user came back.
    const returned = render(
      <CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />,
    );

    // findBy: the wizard consumes the launch marker a microtask after mount
    // (its effect defers state updates — react-hooks/set-state-in-effect).
    expect(await screen.findByRole('status')).toHaveTextContent(
      /did not open, so the camera runtime is not running on this computer.*online on another computer/i,
    );
    expect(screen.queryByRole('link', { name: /legacy helper migration update/i })).toBeNull();
    expect(screen.getByRole('link', { name: /get the latest desktop app/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
    // Consumed: a later visit is a fresh start, not a stale failure banner.
    returned.unmount();
    render(<CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('never calls an offline runtime online after a failed local launch', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <CameraConnectWizard helper={{ state: 'offline', version: '0.1.29' }} />,
    );
    await user.click(screen.getByRole('link', { name: /open camera setup/i }));
    unmount();
    render(<CameraConnectWizard helper={{ state: 'offline', version: '0.1.29' }} />);

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(
      'Open camera setup on the facility computer that runs ProcureMate Desktop.',
    );
    expect(status).not.toHaveTextContent(/online/i);
  });

  it('does not mistake a legacy Helper bounce for a failed launch', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <CameraConnectWizard helper={{ state: 'online', version: '0.1.29' }} />,
    );
    await user.click(screen.getByRole('link', { name: /open camera setup/i }));
    unmount();
    window.location.hash = 'procuremate-cloud-launch';

    render(<CameraConnectWizard />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /this standalone camera helper can’t open the current camera setup/i,
    );
    expect(screen.queryByText(/did not open/i)).toBeNull();
  });

  it("turns a legacy Helper's redirect loop into an update action", async () => {
    window.location.hash = 'procuremate-cloud-launch';

    render(<CameraConnectWizard />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /this standalone camera helper can’t open the current camera setup/i,
    );
    expect(screen.queryByRole('link', { name: /open camera setup/i })).toBeNull();
    expect(screen.queryByText(CAMERA_PLACEMENT_HEADING)).toBeNull();
    expect(screen.getByText('Move to ProcureMate Desktop')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /legacy helper migration update/i })).toBeNull();
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
  });

  it("confirms the Helper's pair link before issuing a cloud assertion and safe return link", async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ pair: '11111111-1111-4111-8111-111111111111' }),
    );
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: { agent_id: '11111111-1111-4111-8111-111111111111' },
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'signed.assertion' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { cameras: [], rooms: [] } }),
      });

    render(<CameraConnectWizard />);

    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Link this computer' }));
    const returnLink = await screen.findByRole('link', { name: /return to camera setup/i });
    // Possession of a pair link alone must not authorize workspace access.
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/ui/cameras/pair/claim',
      expect.objectContaining({
        body: JSON.stringify({ agent_id: '11111111-1111-4111-8111-111111111111', confirmed: true }),
      }),
    );
    const returnUrl = returnLink.getAttribute('href');
    expect(returnUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:47615\/setup#assertion=signed\.assertion&setup=/,
    );
    expect(screen.getByText(/camera runtime linked/i)).toBeTruthy();
    // The placement checklist is for before setup; the return card does not repeat it.
    expect(screen.queryByText(CAMERA_PLACEMENT_HEADING)).toBeNull();
    await waitFor(() =>
      expect(replaceCurrentLocationMock).toHaveBeenCalledWith(window.location, returnUrl),
    );
  });

  it('explains an expired pair link and offers no typed fallback', async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ pair: '11111111-1111-4111-8111-111111111111' }),
    );
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: {
            message: 'This setup link has expired. Open camera setup on the Helper computer again.',
            code: 'invalid_pairing',
          },
        }),
    });

    render(<CameraConnectWizard />);

    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Link this computer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/setup link has expired/i);
    // The 8-character pairing code is gone for good: no manual entry anywhere.
    expect(screen.queryByText(/backup pairing code/i)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'commits locally prepared setup, retaining the handoff if consent recording fails (%s)',
    async (consentFails) => {
      rememberFinish();
      const finish = btoa(
        JSON.stringify({
          ...preparedCamera,
          finish_token: finishToken,
          consent_version: CAMERA_CLIP_CONSENT_VERSION,
        }),
      );
      searchParamsMock.mockReturnValue(new URLSearchParams({ finish }));
      fetchMock
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ ok: true, data: {} }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: consentFails ? 409 : 200,
          json: () =>
            Promise.resolve(
              consentFails
                ? {
                    ok: false,
                    error: {
                      code: 'clip_consent_not_recorded',
                      message:
                        'The camera is set up. Open the Cameras page and confirm its camera notice to start watching.',
                    },
                  }
                : { ok: true, data: { room_name: 'Pantry' } },
            ),
        });

      render(<CameraConnectWizard />);

      const returnLink = await screen.findByRole('link', { name: /finish camera setup/i });
      expect(returnLink.getAttribute('href')).toMatch(
        /^http:\/\/127\.0\.0\.1:47615\/setup#complete=/,
      );
      if (consentFails)
        expect(
          screen.getByText(
            'The camera is set up. Open the Cameras page and confirm its camera notice to start watching.',
          ),
        ).toBeTruthy();
      const activationRequest = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
      expect(JSON.parse(activationRequest?.body as string)).toMatchObject({
        clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
      });
      // The drawn area saves BEFORE activation: a failure leaves the camera
      // inactive instead of briefly live with no meaningful area.
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        '/api/ui/cameras/monitoring-area',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            camera_id: '22222222-2222-4222-8222-222222222222',
            bounding_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
          }),
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        '/api/ui/cameras/activate',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(confirmMock).not.toHaveBeenCalled();
      expect(JSON.parse(sessionStorage.getItem('pm-camera-finish-intent')!)).toMatchObject({
        token: finishToken,
        agentId: preparedCamera.agent_id,
      });
    },
  );

  it.each([false, true])(
    'asks before finishing a callback without intent (confirmed: %s)',
    async (confirmed) => {
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ finish: btoa(JSON.stringify(preparedCamera)) }),
      );
      confirmMock.mockResolvedValue(confirmed);
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              data: url.startsWith('/api/ui/cameras/setup') ? finishSetup : {},
            }),
        }),
      );
      render(<CameraConnectWizard />);

      if (confirmed) {
        await screen.findByRole('link', { name: /finish camera setup/i });
        expect(fetchMock.mock.calls.slice(1).map(([url]) => String(url))).toEqual([
          '/api/ui/cameras/monitoring-area',
          '/api/ui/cameras/activate',
        ]);
      } else {
        expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was changed');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/ui/cameras/setup')),
      ).toHaveLength(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        `/api/ui/cameras/setup?agent_id=${preparedCamera.agent_id}`,
      );
      expect(confirmMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: 'Start watching Pantry?',
          confirmLabel: 'Start watching',
          description: `${CAMERA_CLIP_ANALYSIS_DETAIL} ${CAMERA_CONTINUOUS_VIDEO_NOTE}`,
        }),
      );
    },
  );

  it.each([
    [
      true,
      'Your trial’s camera is in use. The free trial includes one camera. To add another, choose Pro with a card in Billing and add a camera ($100 a month each). You can still fix or move the camera you have.',
      'Review billing',
    ],
    [
      false,
      'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
      'Add a camera in Billing',
    ],
  ])(
    'names what a refused camera needs at Start watching (trial: %s)',
    async (trialCamera, message, label) => {
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ finish: btoa(JSON.stringify(preparedCamera)) }),
      );
      fetchMock.mockImplementation((url: string) => {
        const refused = url === '/api/ui/cameras/activate';
        return Promise.resolve({
          ok: !refused,
          status: refused ? 409 : 200,
          json: () =>
            Promise.resolve(
              refused
                ? {
                    ok: false,
                    // The route answers the paid plan's sentence for every plan.
                    error: {
                      code: 'camera_allowance_reached',
                      message:
                        'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
                    },
                  }
                : {
                    ok: true,
                    data: url.startsWith('/api/ui/cameras/setup') ? finishSetup : {},
                  },
            ),
        });
      });
      // The page counts every slot as used on this load (the camera being
      // prepared has no room yet), so the slots-full notice is requested too.
      render(<CameraConnectWizard trialCamera={trialCamera} slotsFull={{ trial: trialCamera }} />);

      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      // Said once, with one way out: the pre-setup notice stays off this screen.
      const links = screen.getAllByRole('link', { name: label });
      expect(links).toHaveLength(1);
      expect(links[0]).toHaveAttribute('href', '/settings?tab=billing');
      expect(screen.queryByRole('heading', { name: /cameras? (is|are) in use/ })).toBeNull();
      expect(screen.queryByText(/You can still fix or move a camera you already have/)).toBeNull();
      if (trialCamera) {
        expect(screen.getAllByText(/The free trial includes one camera/)).toHaveLength(1);
        expect(screen.getByRole('alert')).not.toHaveTextContent(/Add a camera/);
      }
    },
  );

  it.each(['wrong-agent', 'expired', 'different-token', 'old-version', 'broken-storage'])(
    'asks for clip consent when finish intent is %s',
    async (kind) => {
      rememberFinish(kind);
      if (kind === 'broken-storage') sessionStorage.setItem('pm-camera-finish-intent', '{');
      searchParamsMock.mockReturnValue(
        new URLSearchParams({
          finish: btoa(
            JSON.stringify({
              ...preparedCamera,
              finish_token: finishToken,
              consent_version: kind === 'old-version' ? 'clips-old-1' : CAMERA_CLIP_CONSENT_VERSION,
            }),
          ),
        }),
      );
      confirmMock.mockResolvedValue(false);
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: finishSetup }),
      });
      render(<CameraConnectWizard />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was changed');
      expect(confirmMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ confirmLabel: 'Start watching' }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['camera', 'room'])(
    'refuses an untrusted finish when the %s is missing',
    async (missing) => {
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ finish: btoa(JSON.stringify(preparedCamera)) }),
      );
      fetchMock.mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: {
              ...finishSetup,
              ...(missing === 'camera' ? { cameras: [] } : { rooms: [] }),
            },
          }),
      });
      render(<CameraConnectWizard />);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The room or camera assignment changed',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(confirmMock).not.toHaveBeenCalled();
    },
  );

  it('does not write if the finish page closes while consent is pending', async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ finish: btoa(JSON.stringify(preparedCamera)) }),
    );
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: finishSetup }),
    });
    let answer: ((confirmed: boolean) => void) | undefined;
    const consent = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    confirmMock.mockReturnValue(consent);
    const { unmount } = render(<CameraConnectWizard />);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      answer?.(true);
      await consent;
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'old',
    'new',
    'both',
    'empty',
    'changed',
    'canceled',
    'both-canceled',
    'activation-failed',
    'room-occupied',
    'allowance-full',
  ])('handles an explicitly requested replacement: %s', async (scenario) => {
    if (scenario === 'canceled' || scenario === 'both-canceled')
      confirmMock.mockResolvedValue(false);
    const cameraId = '22222222-2222-4222-8222-222222222222';
    const roomId = '33333333-3333-4333-8333-333333333333';
    const oldId = '44444444-4444-4444-8444-444444444444';
    const current =
      scenario === 'new'
        ? cameraId
        : scenario === 'empty'
          ? null
          : scenario === 'changed'
            ? '55555555-5555-4555-8555-555555555555'
            : oldId;
    searchParamsMock.mockReturnValue(
      new URLSearchParams({
        finish: btoa(
          JSON.stringify({
            agent_id: '11111111-1111-4111-8111-111111111111',
            camera_id: cameraId,
            key: 'mac:AA:BB',
            room_id: roomId,
            label: 'Pantry',
            replace_camera_id: oldId,
            monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
          }),
        ),
      }),
    );
    const calls: string[] = [];
    fetchMock.mockImplementation((url: string) => {
      calls.push(url);
      const fails =
        (scenario === 'activation-failed' ||
          scenario === 'room-occupied' ||
          scenario === 'allowance-full') &&
        url === '/api/ui/cameras/activate';
      return Promise.resolve({
        ok: !fails,
        json: () =>
          Promise.resolve(
            fails
              ? scenario === 'room-occupied'
                ? {
                    ok: false,
                    error: {
                      code: 'room_has_camera',
                      message: 'room1 already has a camera. Replace it or choose another room.',
                    },
                  }
                : scenario === 'allowance-full'
                  ? {
                      ok: false,
                      error: {
                        code: 'camera_allowance_reached',
                        message:
                          'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
                      },
                    }
                  : { ok: false, error: { message: 'Request failed' } }
              : {
                  ok: true,
                  data: url.startsWith('/api/ui/cameras/setup')
                    ? {
                        cameras: [
                          {
                            id: cameraId,
                            room_id:
                              current === cameraId ||
                              scenario === 'both' ||
                              scenario === 'both-canceled'
                                ? roomId
                                : null,
                          },
                          { id: oldId, room_id: current === oldId ? roomId : null },
                          { id: '66666666-6666-4666-8666-666666666666', room_id: roomId },
                        ],
                        rooms: [{ id: roomId, name: 'room1' }],
                      }
                    : {},
                },
          ),
      });
    });
    render(<CameraConnectWizard />);
    if (scenario === 'canceled' || scenario === 'both-canceled') {
      expect(await screen.findByRole('alert')).toHaveTextContent(/replacement canceled/i);
      expect(calls).toHaveLength(1);
      expect(confirmMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ confirmLabel: 'Replace camera' }),
      );
    } else if (scenario === 'changed' || scenario === 'empty') {
      expect(await screen.findByRole('alert')).toHaveTextContent(/room.*changed/i);
      expect(calls).toHaveLength(1);
      expect(confirmMock).not.toHaveBeenCalled();
    } else if (scenario === 'activation-failed') {
      // The server's sentence gets its stop before ours.
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Request failed. Open camera setup and press "Start watching" again.',
      );
      expect(screen.getByRole('alert')).not.toHaveTextContent(/previous camera.*paused/i);
    } else if (scenario === 'allowance-full') {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
      );
      expect(screen.getByRole('link', { name: 'Add a camera in Billing' })).toHaveAttribute(
        'href',
        '/settings?tab=billing',
      );
    } else if (scenario === 'room-occupied') {
      // Pressing Start watching again would be refused the same way.
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'room1 already has a camera. Replace it or choose another room. Choose another room in camera setup, or replace that camera.',
      );
      expect(screen.getByRole('alert')).not.toHaveTextContent(/Start watching/);
    } else {
      expect(await screen.findByRole('link', { name: /finish camera setup/i })).toBeTruthy();
      if (scenario === 'old' || scenario === 'both') {
        expect(confirmMock).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            confirmLabel: 'Replace camera',
            // One camera per room: nothing else in the room keeps watching.
            description:
              'The camera now in room1 will be paused and taken out of the room. Each room has one camera for now.',
          }),
        );
        expect(confirmMock).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ confirmLabel: 'Start watching' }),
        );
        expect(confirmMock).toHaveBeenCalledTimes(2);
        expect(calls.slice(1)).toEqual([
          '/api/ui/cameras/monitoring-area',
          '/api/ui/cameras/activate',
        ]);
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/ui/cameras/activate',
          expect.objectContaining({
            body: JSON.stringify({
              camera_id: cameraId,
              room_id: roomId,
              frame_egress_acknowledged: true,
              clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
              replace_camera_id: oldId,
            }),
          }),
        );
      } else {
        expect(confirmMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ confirmLabel: 'Start watching' }),
        );
        expect(calls).not.toContain(`/api/locations/${roomId}`);
      }
    }
    expect(calls[0]).toBe('/api/ui/cameras/setup?agent_id=11111111-1111-4111-8111-111111111111');
    expect(calls.filter((url) => url.startsWith('/api/ui/cameras/setup'))).toHaveLength(1);
    expect(calls).not.toContain(`/api/locations/${roomId}`);
  });

  it('never activates when the drawn area could not be saved', async () => {
    rememberFinish();
    // Area-first is the failure contract: if the PUT fails, the camera stays
    // inactive and there is nothing to roll back.
    const finish = btoa(
      JSON.stringify({
        ...preparedCamera,
        finish_token: finishToken,
        consent_version: CAMERA_CLIP_CONSENT_VERSION,
      }),
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ finish }));
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () =>
        Promise.resolve({ ok: false, error: { message: 'Select a larger inventory area.' } }),
    });

    render(<CameraConnectWizard />);

    expect(await screen.findByText(/select a larger inventory area/i)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/monitoring-area',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('refuses a legacy whole-frame area and names the fix instead of activating', async () => {
    // The pre-PM-450 Helper hard-coded {0,0,1,1}. Activating with it would
    // recreate the exact camera that watches everything and reports nothing.
    const finish = btoa(
      JSON.stringify({
        agent_id: '11111111-1111-4111-8111-111111111111',
        camera_id: '22222222-2222-4222-8222-222222222222',
        key: 'mac:AA:BB',
        room_id: '33333333-3333-4333-8333-333333333333',
        monitoring_box: { x: 0, y: 0, width: 1, height: 1 },
      }),
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ finish }));

    render(<CameraConnectWizard />);

    expect(await screen.findByText(/install procuremate desktop on that computer/i)).toBeTruthy();
    expect(screen.getByText(/the camera was not turned on/i)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards room context into the Helper setup payload', async () => {
    const beforeHandoff = Date.now();
    // room-detail links here with ?room=<id>&roomName=<name>; the Helper's
    // local page preselects that room from `preferred_room_id`.
    searchParamsMock.mockReturnValue(
      new URLSearchParams({
        agent_id: '11111111-1111-4111-8111-111111111111',
        room: '44444444-4444-4444-8444-444444444444',
        roomName: 'Pantry',
      }),
    );
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { assertion: 'signed.assertion' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { cameras: [], rooms: [] } }),
      });

    render(<CameraConnectWizard />);

    const returnLink = await screen.findByRole('link', { name: /return to camera setup/i });
    const setupFragment = returnLink.getAttribute('href')?.split('&setup=')[1] ?? '';
    const decoded = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(setupFragment.replaceAll('-', '+').replaceAll('_', '/')),
          (character) => character.charCodeAt(0),
        ),
      ),
    ) as Record<string, unknown>;
    expect(decoded).toMatchObject({
      cameras: [],
      rooms: [],
      preferred_room_id: '44444444-4444-4444-8444-444444444444',
      clip_consent: {
        version: CAMERA_CLIP_CONSENT_VERSION,
        detail: CAMERA_CLIP_ANALYSIS_DETAIL,
        video_note: CAMERA_CONTINUOUS_VIDEO_NOTE,
      },
    });
    expect(decoded.finish_token).toMatch(/^[0-9a-f-]{36}$/);
    const intent = JSON.parse(sessionStorage.getItem('pm-camera-finish-intent')!) as {
      token: string;
      agentId: string;
      expiresAt: number;
    };
    expect(intent).toMatchObject({ token: decoded.finish_token, agentId: preparedCamera.agent_id });
    expect(intent.expiresAt).toBeGreaterThanOrEqual(beforeHandoff + 30 * 60_000);
    expect(intent.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    expect(screen.getByText(/you are connecting a camera for pantry/i)).toBeTruthy();
  });

  it('pauses an activated camera when the Helper reports a failed local commit', async () => {
    const pause = btoa(
      JSON.stringify({
        agent_id: '11111111-1111-4111-8111-111111111111',
        camera_id: '22222222-2222-4222-8222-222222222222',
        key: 'compensation-key-1',
      }),
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ pause }));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: {} }),
    });

    render(<CameraConnectWizard />);

    const returnLink = await screen.findByRole('link', { name: /return to camera setup/i });
    expect(returnLink.getAttribute('href')).toBe(
      'http://127.0.0.1:47615/setup#paused=compensation-key-1',
    );
    expect(screen.getByText(/camera paused/i)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cameras/22222222-2222-4222-8222-222222222222',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ status: 'paused' }),
      }),
    );
  });

  it('surfaces a pause failure instead of pretending the camera stopped', async () => {
    const pause = btoa(
      JSON.stringify({
        agent_id: '11111111-1111-4111-8111-111111111111',
        camera_id: '22222222-2222-4222-8222-222222222222',
        key: 'compensation-key-1',
      }),
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ pause }));
    fetchMock.mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Camera not found.' } }),
    });

    render(<CameraConnectWizard />);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/camera not found/i));
    expect(replaceCurrentLocationMock).not.toHaveBeenCalled();
  });

  it('shows a retryable error when the secure handoff cannot be created', async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ agent_id: '11111111-1111-4111-8111-111111111111' }),
    );
    fetchMock.mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({ ok: false, error: { message: 'This Helper needs an update.' } }),
    });

    render(<CameraConnectWizard />);

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/this helper needs an update/i),
    );
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toBeTruthy();
  });
});

describe('Editing the watched area', () => {
  it('updates only the area and keeps activation and room assignment unchanged', async () => {
    const payload = {
      camera_id: '22222222-2222-4222-8222-222222222222',
      key: 'saved-camera',
      edit_token: '33333333-3333-4333-8333-333333333333',
      monitoring_box: { x: 0.1, y: 0.1, width: 0.7, height: 0.6 },
    };
    window.sessionStorage.setItem(
      'pm-camera-area-edit-intent',
      '33333333-3333-4333-8333-333333333333',
    );
    searchParamsMock.mockReturnValue(new URLSearchParams({ area: btoa(JSON.stringify(payload)) }));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: {} }),
    });
    render(<CameraConnectWizard />);
    const link = await screen.findByRole('link', { name: /return to camera setup/i });
    expect(link.getAttribute('href')).toContain('#area_saved=');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/ui/cameras/monitoring-area', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ camera_id: payload.camera_id, bounding_box: payload.monitoring_box }),
    });
  });
});

it('keeps a failed area save in recovery instead of claiming success', async () => {
  window.sessionStorage.setItem(
    'pm-camera-area-edit-intent',
    '33333333-3333-4333-8333-333333333333',
  );
  searchParamsMock.mockReturnValue(
    new URLSearchParams({
      area: btoa(
        JSON.stringify({
          camera_id: '22222222-2222-4222-8222-222222222222',
          key: 'saved-camera',
          edit_token: '33333333-3333-4333-8333-333333333333',
          monitoring_box: { x: 0.1, y: 0.1, width: 0.7, height: 0.6 },
        }),
      ),
    }),
  );
  fetchMock.mockResolvedValueOnce({
    ok: false,
    json: () => Promise.resolve({ ok: false, error: { message: 'Camera unavailable' } }),
  });
  render(<CameraConnectWizard />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Camera unavailable');
  expect(replaceCurrentLocationMock).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('refuses an area callback that was not launched from this tab', async () => {
  searchParamsMock.mockReturnValue(
    new URLSearchParams({
      area: btoa(
        JSON.stringify({
          camera_id: '22222222-2222-4222-8222-222222222222',
          key: 'saved-camera',
          edit_token: '33333333-3333-4333-8333-333333333333',
          monitoring_box: { x: 0.1, y: 0.1, width: 0.7, height: 0.6 },
        }),
      ),
    }),
  );
  render(<CameraConnectWizard />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Reopen camera setup');
  expect(fetchMock).not.toHaveBeenCalled();
});
