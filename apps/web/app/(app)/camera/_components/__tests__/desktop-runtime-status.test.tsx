import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CameraHelperStatus, ElectronAPI } from '@/lib/platform';
import { DesktopRuntimeStatus } from '../desktop-runtime-status';

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }));

const running: CameraHelperStatus = {
  phase: 'running',
  version: '1.4.0',
  paired: true,
  discoveredCameraCount: 3,
  configuredCameraCount: 2,
  monitoringFault: null,
  cloudError: null,
  storageWarning: null,
  authenticationRequired: null,
  relinkReason: null,
  pairingCodeExpired: false,
  droppedResultsTotal: 0,
  droppedResultsSinceReport: 0,
  runtimeWarning: null,
  restartCount: 0,
  updatedAt: '2026-08-27T12:00:00.000Z',
};

function electronApi(status = running): ElectronAPI {
  return {
    platform: 'win32',
    getAppVersion: vi.fn().mockResolvedValue('1.0.0'),
    getCameraStatus: vi.fn().mockResolvedValue(status),
    restartCameraHelper: vi.fn().mockResolvedValue({ ...status, phase: 'starting' }),
    switchCameraWorkspace: vi.fn().mockResolvedValue({
      ...status,
      paired: false,
      relinkReason: 'workspace_switch',
    }),
    openCameraSetup: vi.fn().mockResolvedValue(undefined),
    onCameraUpdate: vi.fn().mockReturnValue(() => undefined),
    openExternal: vi.fn().mockResolvedValue(undefined),
    getOpenAtLogin: vi.fn().mockResolvedValue(true),
    setOpenAtLogin: vi.fn().mockResolvedValue(true),
  };
}

afterEach(() => {
  delete window.electronAPI;
  refreshMock.mockReset();
});

describe('DesktopRuntimeStatus', () => {
  it.each(['starting', 'running'] as const)(
    'shows a plan pause instead of a %s runtime and restores controls when access returns',
    async (phase) => {
      window.electronAPI = electronApi({ ...running, phase });
      const { rerender } = render(<DesktopRuntimeStatus canManage monitoringBlocked />);

      expect(await screen.findByText('Camera monitoring is paused by your plan')).toBeVisible();
      expect(screen.getByRole('link', { name: 'Check camera allowance' })).toHaveAttribute(
        'href',
        '/settings?tab=billing',
      );
      expect(screen.queryByRole('button', { name: /restart monitoring/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /camera setup/i })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /switch workspace/i })).toBeVisible();

      rerender(<DesktopRuntimeStatus canManage monitoringBlocked={false} />);
      expect(
        screen.queryByText('Camera monitoring is paused by your plan'),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /camera setup/i })).toBeVisible();
    },
  );

  it('gives staff an admin action when the workspace plan pauses monitoring', async () => {
    window.electronAPI = electronApi();
    render(<DesktopRuntimeStatus canManage={false} monitoringBlocked />);
    expect(
      await screen.findByText(/Ask an admin to check the workspace’s camera allowance/),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Check camera allowance' })).not.toBeInTheDocument();
  });

  it('names the stalled camera and gives a recovery action despite a ready helper', async () => {
    window.electronAPI = electronApi({
      ...running,
      diagnostics: {
        cameras: [
          {
            cameraId: 'cam',
            state: 'stalled',
            frameAgeSeconds: 15,
            decodedFrames: 20,
            captureFailures: 1,
          },
        ],
        frames: null,
        events: null,
        resultCount: 0,
        lastResultSeconds: null,
        p95ResultSeconds: null,
        maxResultSeconds: null,
        warning: 'stalled',
      },
    });
    render(<DesktopRuntimeStatus canManage cameraNames={{ cam: 'Pantry' }} />);
    expect(await screen.findByText('Check camera monitoring')).toBeVisible();
    expect(screen.getByText('Video interrupted')).toBeVisible();
    expect(screen.getByText(/Pantry.*Last frame 15s ago/)).toBeVisible();
    expect(screen.getByText(/Check its power and network connection/)).toBeVisible();
    expect(screen.queryByText('Running')).not.toBeInTheDocument();
  });

  it.each(['overloaded', 'delayed', 'failed'] as const)(
    'sends a %s warning to Review changes by the page’s own name',
    async (warning) => {
      window.electronAPI = electronApi({
        ...running,
        diagnostics: {
          cameras: [],
          frames: null,
          events: null,
          resultCount: 0,
          lastResultSeconds: null,
          p95ResultSeconds: null,
          maxResultSeconds: null,
          warning,
        },
      });
      render(<DesktopRuntimeStatus canManage />);
      expect(await screen.findByText(/check Review changes/i)).toBeVisible();
      expect(screen.queryByText(/Inventory review/)).not.toBeInTheDocument();
    },
  );

  it.each([true, false])(
    'says a camera needs its login instead of blaming power or network (manager %s)',
    async (canManage) => {
      window.electronAPI = electronApi({
        ...running,
        diagnostics: {
          cameras: [
            {
              cameraId: 'cam',
              state: 'stalled',
              frameAgeSeconds: null,
              decodedFrames: 0,
              captureFailures: 4,
              loginNeeded: true,
            },
          ],
          frames: null,
          events: null,
          resultCount: 0,
          lastResultSeconds: null,
          p95ResultSeconds: null,
          maxResultSeconds: null,
          warning: 'login',
        },
      });
      render(<DesktopRuntimeStatus canManage={canManage} cameraNames={{ cam: 'Pantry' }} />);
      expect(await screen.findByText('Camera login needed')).toBeVisible();
      expect(screen.getByText(/Pantry/)).toBeVisible();
      expect(screen.getByText(/refused its saved login/)).toBeVisible();
      expect(
        screen.getByText(
          canManage
            ? /open Camera setup, choose Check live view, and enter the new login/
            : /ask an admin to enter the new login/,
        ),
      ).toBeVisible();
      // A locked camera refuses even its correct login: never a dead end.
      expect(screen.getByText(/unplug the camera for 10 seconds/)).toBeVisible();
      expect(screen.queryByText(/power and network/)).not.toBeInTheDocument();
      expect(screen.queryByText('Video interrupted')).not.toBeInTheDocument();
    },
  );

  it.each([0, 1, 3])(
    'keeps a paused runtime idle with %i discoveries until monitoring resumes',
    async (discoveredCameraCount) => {
      const api = electronApi({ ...running, configuredCameraCount: 0, discoveredCameraCount });
      window.electronAPI = api;
      render(<DesktopRuntimeStatus canManage />);
      expect(await screen.findByText('Camera monitoring is idle')).toBeVisible();
      expect(
        screen.getByText(/Resume a paused camera below, or open Camera setup to connect a camera/),
      ).toBeVisible();
      expect(screen.queryByText('Finish camera setup')).not.toBeInTheDocument();
      expect(screen.queryByText('Running')).not.toBeInTheDocument();

      const listener = vi.mocked(api.onCameraUpdate).mock.calls[0]![0];
      act(() => listener(running));
      expect(await screen.findByText('Camera monitoring is built into ProcureMate')).toBeVisible();
      expect(screen.queryByText('Camera monitoring is idle')).not.toBeInTheDocument();
    },
  );

  it('gives staff an admin action when no cameras are enabled for monitoring', async () => {
    window.electronAPI = electronApi({ ...running, configuredCameraCount: 0 });
    render(<DesktopRuntimeStatus canManage={false} />);
    expect(await screen.findByText('Camera monitoring is idle')).toBeVisible();
    expect(
      screen.getByText('Ask an admin to resume monitoring or connect a camera.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /camera setup/i })).not.toBeInTheDocument();
  });

  it.each([
    [
      true,
      1,
      'A camera is waiting for the camera notice',
      /Confirm the camera notice on the Cameras page/,
    ],
    [false, 2, '2 cameras are waiting for the camera notice', /Ask an owner or manager to confirm/],
  ])(
    'says cameras wait for their notice, not that one is paused (manager %s)',
    async (canManage, consentHeldCount, title, detail) => {
      window.electronAPI = electronApi({ ...running, configuredCameraCount: 0 });
      render(<DesktopRuntimeStatus canManage={canManage} consentHeldCount={consentHeldCount} />);
      expect(await screen.findByText(title)).toBeVisible();
      expect(screen.getByText(detail)).toBeVisible();
      expect(screen.getByText('Needs your OK')).toBeVisible();
      expect(screen.queryByText('Camera monitoring is idle')).not.toBeInTheDocument();
      expect(screen.queryByText(/paused/i)).not.toBeInTheDocument();
    },
  );

  it('does not overwrite a newer runtime event with a late initial status response', async () => {
    const api = electronApi();
    let resolveInitial!: (status: CameraHelperStatus) => void;
    api.getCameraStatus = vi.fn(
      () =>
        new Promise<CameraHelperStatus>((resolve) => {
          resolveInitial = resolve;
        }),
    );
    window.electronAPI = api;
    render(<DesktopRuntimeStatus canManage />);
    const listener = vi.mocked(api.onCameraUpdate).mock.calls[0]![0];
    act(() => listener({ ...running, phase: 'stopped' }));
    expect(await screen.findByText('Camera monitoring is stopped')).toBeVisible();
    await act(async () => {
      resolveInitial(running);
      await Promise.resolve();
    });
    expect(screen.getByText('Camera monitoring is stopped')).toBeVisible();
  });

  it('keeps a setup launch failure separate from confirmed runtime health', async () => {
    const api = electronApi();
    vi.mocked(api.openCameraSetup).mockRejectedValue(new Error('window failed'));
    window.electronAPI = api;
    render(<DesktopRuntimeStatus canManage />);
    fireEvent.click(await screen.findByRole('button', { name: /camera setup/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not open camera setup/i);
    expect(screen.getByText('Camera monitoring is built into ProcureMate')).toBeVisible();
  });
  it('does not add a duplicate surface in a browser', () => {
    render(<DesktopRuntimeStatus canManage />);
    expect(screen.queryByText(/built into procuremate/i)).not.toBeInTheDocument();
  });

  it('shows the embedded runtime and controls it through the narrow preload API', async () => {
    const api = electronApi();
    const browserConfirm = vi.spyOn(window, 'confirm');
    window.electronAPI = api;
    render(<DesktopRuntimeStatus canManage />);

    expect(await screen.findByText('Camera monitoring is built into ProcureMate')).toBeVisible();
    expect(screen.getByText('2 cameras are configured for monitoring.')).toBeVisible();
    expect(screen.getByText('Desktop v1.0.0 · Camera runtime v1.4.0')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /restart monitoring/i }));
    await vi.waitFor(() => expect(api.restartCameraHelper).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /starts with this computer: on/i }));
    await vi.waitFor(() => expect(api.setOpenAtLogin).toHaveBeenCalledWith(false));

    fireEvent.click(screen.getByRole('button', { name: /switch workspace/i }));
    await vi.waitFor(() => expect(api.switchCameraWorkspace).toHaveBeenCalledOnce());
    expect(browserConfirm).not.toHaveBeenCalled();
    expect(await screen.findByText('Link camera monitoring to its new workspace')).toBeVisible();
    expect(screen.getByText(/finished sending all queued camera evidence/i)).toBeVisible();
    expect(screen.getByText(/camera settings and camera logins remain/i)).toBeVisible();
    expect(screen.queryByText(/pending results remain/i)).not.toBeInTheDocument();
  });

  it.each(['needs_approval', 'disabled_by_os'] as const)(
    'routes %s start-at-login state to operating system settings',
    async (startupStatus) => {
      const api = electronApi();
      api.getStartupPreference = vi.fn().mockResolvedValue({
        enabled: false,
        status: startupStatus,
      });
      api.openStartupSettings = vi.fn().mockResolvedValue(undefined);
      window.electronAPI = api;
      render(<DesktopRuntimeStatus canManage />);

      const button = await screen.findByRole('button', {
        name:
          startupStatus === 'needs_approval'
            ? /allow start at login in system settings/i
            : /open startup apps settings/i,
      });
      fireEvent.click(button);

      await vi.waitFor(() => expect(api.openStartupSettings).toHaveBeenCalledOnce());
      expect(await screen.findByRole('alert')).toHaveTextContent(/login items or startup apps/i);
      expect(api.setOpenAtLogin).not.toHaveBeenCalled();
    },
  );

  it('explains that a mounted macOS app must move before start at login can be enabled', async () => {
    const api = electronApi();
    api.platform = 'darwin';
    api.getStartupPreference = vi.fn().mockResolvedValue({
      enabled: false,
      status: 'unavailable_location',
    });
    window.electronAPI = api;
    render(<DesktopRuntimeStatus canManage />);

    fireEvent.click(
      await screen.findByRole('button', { name: /move to applications to start at login/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /move procuremate to applications, reopen it there/i,
    );
    expect(api.setOpenAtLogin).not.toHaveBeenCalled();
  });

  it('surfaces safe recovery warnings and gives admins an action', async () => {
    const api = electronApi({
      ...running,
      storageWarning: 'Camera evidence could not be stored safely.',
      authenticationRequired: 'This secret link is no longer accepted.',
      droppedResultsTotal: 4,
      droppedResultsSinceReport: 2,
    });
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);

    expect(await screen.findByText('Camera evidence needs attention')).toBeVisible();
    expect(screen.getByText(/camera evidence could not be stored safely/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /camera setup/i })).toBeVisible();
  });

  it('shows a restart as starting while recognition gets ready, not as a problem', async () => {
    window.electronAPI = electronApi({ ...running, phase: 'starting' });

    render(<DesktopRuntimeStatus canManage />);

    expect(await screen.findByText('Starting built-in camera monitoring')).toBeVisible();
    expect(screen.getByText(/getting product recognition ready/i)).toBeVisible();
    expect(screen.queryByText('Needs attention')).not.toBeInTheDocument();
  });

  it('reports an exhausted watchdog instead of claiming monitoring is running', async () => {
    const api = electronApi({
      ...running,
      phase: 'degraded',
      runtimeWarning:
        'Built-in camera monitoring could not recover automatically. Restart monitoring to retry.',
    });
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);

    expect(await screen.findByText('Built-in camera monitoring needs attention')).toBeVisible();
    expect(screen.queryByText(/^Running$/)).not.toBeInTheDocument();
  });

  it('does not offer workspace switching before the runtime is linked', async () => {
    const api = electronApi({ ...running, paired: false });
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);

    expect(await screen.findByText('Link built-in camera monitoring')).toBeVisible();
    expect(screen.queryByRole('button', { name: /switch workspace/i })).not.toBeInTheDocument();
  });

  it('keeps the current workspace clear when queued evidence blocks a switch', async () => {
    const api = electronApi();
    vi.mocked(api.switchCameraWorkspace).mockRejectedValueOnce(
      new Error('workspace_switch_refused:pending_evidence'),
    );
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);
    fireEvent.click(await screen.findByRole('button', { name: /switch workspace/i }));

    expect(
      await screen.findByText(/camera monitoring remains linked to this workspace/i),
    ).toBeVisible();
    expect(
      screen.getByText(/still holds camera results ProcureMate hasn’t accepted yet/i),
    ).toBeVisible();
    expect(screen.queryByText(/\bwait\b/i)).not.toBeInTheDocument();
    expect(api.getCameraStatus).toHaveBeenCalledTimes(2);
  });

  it('advises restart and support when capture cannot stop safely', async () => {
    const api = electronApi();
    vi.mocked(api.switchCameraWorkspace).mockRejectedValueOnce(
      new Error('workspace_switch_refused:capture_wont_stop'),
    );
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);
    fireEvent.click(await screen.findByRole('button', { name: /switch workspace/i }));

    expect(await screen.findByText(/could not pause safely/i)).toBeVisible();
    expect(screen.getByText(/restart procuremate desktop/i)).toBeVisible();
    expect(screen.getByText(/contact procuremate support/i)).toBeVisible();
  });

  it('directs an unlinked runtime to Camera setup before switching', async () => {
    const api = electronApi();
    vi.mocked(api.switchCameraWorkspace).mockRejectedValueOnce(
      new Error('workspace_switch_refused:not_paired'),
    );
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);
    fireEvent.click(await screen.findByRole('button', { name: /switch workspace/i }));

    expect(await screen.findByText(/camera monitoring is not linked yet/i)).toBeVisible();
    expect(screen.getByText(/open camera setup and link this computer/i)).toBeVisible();
  });

  it('keeps internal failures actionable without exposing private details', async () => {
    const api = electronApi();
    vi.mocked(api.switchCameraWorkspace).mockRejectedValueOnce(
      new Error('private camera backend detail'),
    );
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage />);
    fireEvent.click(await screen.findByRole('button', { name: /switch workspace/i }));

    expect(await screen.findByText(/could not safely switch workspaces/i)).toBeVisible();
    expect(screen.getByText(/restart procuremate desktop/i)).toBeVisible();
    expect(screen.getByText(/contact procuremate support/i)).toBeVisible();
    expect(screen.queryByText(/private camera backend detail/i)).not.toBeInTheDocument();
  });

  it('offers recovery when the desktop runtime cannot be reached', async () => {
    const api = electronApi();
    vi.mocked(api.getCameraStatus).mockRejectedValueOnce(new Error('bridge unavailable'));
    vi.mocked(api.restartCameraHelper).mockRejectedValueOnce(new Error('restart failed'));
    window.electronAPI = api;
    render(<DesktopRuntimeStatus canManage />);

    expect(
      await screen.findByText(
        'ProcureMate could not reach built-in camera monitoring. Try restarting it.',
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /restart monitoring/i }));
    await vi.waitFor(() => expect(api.restartCameraHelper).toHaveBeenCalledOnce());
    expect(screen.getByText('Needs attention')).toBeVisible();
  });

  it('keeps local desktop controls read-only for staff', async () => {
    const api = electronApi();
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage={false} />);

    expect(await screen.findByText('Camera monitoring is built into ProcureMate')).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(api.restartCameraHelper).not.toHaveBeenCalled();
    expect(api.switchCameraWorkspace).not.toHaveBeenCalled();
    expect(api.openCameraSetup).not.toHaveBeenCalled();
    expect(api.setOpenAtLogin).not.toHaveBeenCalled();
  });

  it('does not tell staff to use recovery controls that are hidden from them', async () => {
    const api = electronApi({
      ...running,
      phase: 'degraded',
      runtimeWarning:
        'Built-in camera monitoring could not recover automatically. Restart monitoring to retry.',
    });
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage={false} />);

    expect(await screen.findByText(/ask an admin to open camera settings/i)).toBeVisible();
    expect(screen.queryByText(/restart monitoring to retry/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('does not tell staff to restart stopped monitoring they cannot restart', async () => {
    const api = electronApi({ ...running, phase: 'stopped' });
    window.electronAPI = api;

    render(<DesktopRuntimeStatus canManage={false} />);

    expect(await screen.findByText('Camera monitoring is stopped')).toBeVisible();
    expect(screen.queryByText(/restart monitoring here/i)).not.toBeInTheDocument();
    expect(screen.getByText(/ask an admin/i)).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
  describe('which workspace this computer is linked to (WS7-T10)', () => {
    const OURS = '11111111-1111-4111-8111-111111111111';
    const THEIRS = '22222222-2222-4222-8222-222222222222';
    const linked = (agentId?: string) => ({
      ...running,
      ...(agentId ? { agentId } : {}),
      diagnostics: {
        cameras: [
          {
            cameraId: 'cam-b',
            state: 'live' as const,
            frameAgeSeconds: 1,
            decodedFrames: 10,
            captureFailures: 0,
          },
        ],
        frames: null,
        events: null,
        resultCount: 0,
        lastResultSeconds: null,
        p95ResultSeconds: null,
        maxResultSeconds: null,
        warning: null,
      },
    });

    it('confirms with a fresh read, then offers one Switch to this workspace', async () => {
      const api = electronApi(linked(THEIRS));
      window.electronAPI = api;
      render(<DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />);

      expect(
        await screen.findByText('This computer is watching cameras for a different workspace'),
      ).toBeVisible();
      expect(refreshMock).toHaveBeenCalledOnce();
      expect(screen.getByText('Other workspace')).toBeVisible();
      expect(screen.getByText(/so it is not watching Acme’s cameras/)).toBeVisible();
      // One way out, and nothing about the other workspace's cameras.
      expect(screen.queryByRole('button', { name: /^camera setup$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /switch workspace/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/local camera/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Switch to Acme' }));
      await vi.waitFor(() => expect(api.switchCameraWorkspace).toHaveBeenCalledOnce());
    });

    it('reads as linked here once the fresh read lists this computer', async () => {
      window.electronAPI = electronApi(linked(THEIRS));
      const { rerender } = render(
        <DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />,
      );
      await screen.findByText('This computer is watching cameras for a different workspace');

      rerender(
        <DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS, THEIRS]} />,
      );
      expect(await screen.findByText(/Linked to Acme\./)).toBeVisible();
      expect(
        screen.queryByText('This computer is watching cameras for a different workspace'),
      ).not.toBeInTheDocument();
    });

    it('says which workspace it is linked to, without a refresh', async () => {
      window.electronAPI = electronApi(linked(OURS));
      render(<DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />);
      expect(await screen.findByText(/configured for monitoring\. Linked to Acme\./)).toBeVisible();
      expect(refreshMock).not.toHaveBeenCalled();
    });

    it('behaves as before on a Desktop that reports no runtime id', async () => {
      window.electronAPI = electronApi(linked());
      render(<DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />);
      expect(await screen.findByText('Camera monitoring is built into ProcureMate')).toBeVisible();
      expect(screen.queryByText(/Linked to/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /switch workspace/i })).toBeVisible();
      expect(refreshMock).not.toHaveBeenCalled();
    });

    it('never says this workspace stays linked when a switch from elsewhere is refused', async () => {
      const api = electronApi(linked(THEIRS));
      vi.mocked(api.switchCameraWorkspace).mockRejectedValueOnce(
        new Error('workspace_switch_refused:pending_evidence'),
      );
      window.electronAPI = api;
      render(<DesktopRuntimeStatus canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Acme' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'This computer is still linked to the other workspace',
      );
    });

    it('never offers a gated admin a switch it could not finish', async () => {
      // Switching unlinks this computer; without Camera setup the admin could not
      // link it again, so monitoring would end in both workspaces.
      const api = electronApi(linked(THEIRS));
      window.electronAPI = api;
      render(
        <DesktopRuntimeStatus
          canManage
          helperSetupEnabled={false}
          workspaceName="Acme"
          workspaceAgentIds={[OURS]}
        />,
      );
      expect(
        await screen.findByText(/switching now would leave this computer unlinked/),
      ).toBeVisible();
      expect(screen.getByText(/ProcureMate will move it to Acme with you./)).toBeVisible();
      expect(screen.queryByRole('button', { name: /switch/i })).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Email ProcureMate' })).toHaveAttribute(
        'href',
        'mailto:support@procuremateai.com?subject=Switch%20on%20camera%20setup',
      );
      expect(api.switchCameraWorkspace).not.toHaveBeenCalled();
    });

    it('tells staff to ask an admin, with no switch', async () => {
      window.electronAPI = electronApi(linked(THEIRS));
      render(
        <DesktopRuntimeStatus canManage={false} workspaceName="Acme" workspaceAgentIds={[OURS]} />,
      );
      expect(await screen.findByText(/Ask an admin to switch it to Acme\./)).toBeVisible();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('puts the other-workspace title in the compact Home notice', async () => {
      window.electronAPI = electronApi(linked(THEIRS));
      render(
        <DesktopRuntimeStatus compact canManage workspaceName="Acme" workspaceAgentIds={[OURS]} />,
      );
      expect(
        await screen.findByText('This computer is watching cameras for a different workspace'),
      ).toBeVisible();
    });
  });

  it('never tells a gated admin to open Camera setup it cannot open', async () => {
    // After a switch the card asks for a new link; for a gated admin that is support.
    window.electronAPI = electronApi({
      ...running,
      paired: false,
      relinkReason: 'workspace_switch',
    });
    render(<DesktopRuntimeStatus canManage helperSetupEnabled={false} />);
    expect(await screen.findByText('Link camera monitoring to its new workspace')).toBeVisible();
    expect(screen.getByText(/ProcureMate will fix the connection with you./)).toBeVisible();
    expect(screen.queryByText(/open camera setup/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Email ProcureMate' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^camera setup$/i })).not.toBeInTheDocument();
  });

  it('gives a gated admin on a linked computer support instead of setup or a switch', async () => {
    window.electronAPI = electronApi({ ...running, configuredCameraCount: 0 });
    render(<DesktopRuntimeStatus canManage helperSetupEnabled={false} />);
    expect(await screen.findByText('Camera monitoring is idle')).toBeVisible();
    expect(screen.queryByText(/open camera setup/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /restart monitoring/i })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Email ProcureMate' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^camera setup$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /switch workspace/i })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    'tells staff to ask an admin to link the computer, not to email support (compact %s)',
    async (compact) => {
      // Staff cannot link a computer whatever support switches on, so support is no help.
      window.electronAPI = electronApi({ ...running, paired: false });
      render(
        <DesktopRuntimeStatus compact={compact} canManage={false} helperSetupEnabled={false} />,
      );
      expect(await screen.findByText('Link built-in camera monitoring')).toBeVisible();
      expect(screen.queryByText('Camera setup isn’t switched on for you yet')).toBeNull();
      expect(screen.queryByText(/support@procuremateai\.com/)).toBeNull();
      if (!compact) {
        expect(
          screen.getByText('Ask an admin to link this computer to your workspace.'),
        ).toBeVisible();
      }
    },
  );

  it('gives a gated admin the per-person title and the support path, not camera setup', async () => {
    window.electronAPI = electronApi({ ...running, paired: false });
    render(<DesktopRuntimeStatus canManage helperSetupEnabled={false} />);
    expect(await screen.findByText('Camera setup isn’t switched on for you yet')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Email ProcureMate' })).toHaveAttribute(
      'href',
      'mailto:support@procuremateai.com?subject=Switch%20on%20camera%20setup',
    );
    expect(screen.queryByRole('button', { name: /^camera setup$/i })).not.toBeInTheDocument();
  });
});
