import { describe, expect, it, vi } from 'vitest';
import { render as renderBare, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { WatchPanel } from '@/app/(app)/camera/_components/watch-panel';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';

const { refreshMock, pushMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  pushMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, push: pushMock }),
}));

/**
 * The panel offers "Revoke helper", which confirms before acting, so it needs the
 * provider the authed shell already supplies. Wrapping here rather than making the
 * button tolerate a missing provider: silently skipping a confirmation because a
 * provider was absent is exactly the failure a confirmation exists to prevent.
 */
function render(ui: ReactElement) {
  return renderBare(<ConfirmDialogProvider>{ui}</ConfirmDialogProvider>);
}

function camera(over: Partial<CameraHubModel['cameras'][number]> = {}) {
  return {
    id: 'c1',
    label: 'Supply shelf',
    identity: null,
    connectionType: 'rtsp',
    state: 'monitoring' as const,
    pill: { label: 'Watching', tone: 'is-pos' as const, showsLastEvent: false },
    room: { id: 'r1', name: 'Supply room' },
    lastSeenAt: null,
    latestInferenceAt: null,
    pendingReviewCount: 0,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: null,
    rediscoverable: true,
    clipConsentNeeded: false,
    ...over,
  };
}

function hub(over: Partial<CameraHubModel> = {}): CameraHubModel {
  const cameras = over.cameras ?? [camera()];
  const watching = cameras.filter(
    (c) => c.state === 'monitoring' || c.state === 'connected',
  ).length;
  const lastHeartbeatAt = new Date().toISOString();
  return {
    helper: {
      state: 'online',
      agentId: 'a1',
      version: '0.1.11',
      lastHeartbeatAt,
      nextAction: null,
    },
    helpers: [
      {
        agentId: 'a1',
        version: '0.1.11',
        lastHeartbeatAt,
        state: 'online',
        ownedCameraCount: cameras.length,
      },
    ],
    multipleHelpersOnline: false,
    cameras,
    assignableRooms: [],
    roomCount: 0,
    coverage: { watching, attention: cameras.length - watching, total: cameras.length },
    totalPendingReviews: 0,
    inferenceDisabled: false,
    inferenceDisabledReason: null,
    ...over,
  };
}

describe('<WatchPanel>', () => {
  it.each([
    ['workspace_not_authorized', /facility approves sending camera clips to Google Gemini/i],
    ['not_configured', /switched off for this deployment/i],
  ] as const)('explains the %s reading block and next step', (reason, message) => {
    render(
      <WatchPanel
        hub={hub({ inferenceDisabled: true, inferenceDisabledReason: reason })}
        canManage
      />,
    );
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByText(/ask ProcureMate/i)).toBeInTheDocument();
  });

  it('states plainly that no cameras are connected when there are no cameras', () => {
    render(
      <WatchPanel
        hub={hub({ cameras: [], coverage: { watching: 0, attention: 0, total: 0 } })}
        canManage
      />,
    );
    expect(
      screen.getByRole('heading', { name: /no cameras are connected yet/i }),
    ).toBeInTheDocument();
    // No coverage figure for a location that never started.
    expect(screen.queryByText(/0 of 0/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /add a camera/i })).not.toBeInTheDocument();
  });

  it('does not call a discovered but unconfigured device connected', () => {
    render(
      <WatchPanel
        hub={hub({
          cameras: [camera({ state: 'needs_setup' })],
          coverage: { watching: 0, attention: 1, total: 1 },
        })}
        canManage
      />,
    );

    expect(
      screen.getByRole('heading', { name: /no cameras are connected yet/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/camera was found and still needs setup/i)).toBeInTheDocument();
  });

  it('keeps the live hub useful while network-camera setup is gated', () => {
    render(
      <WatchPanel
        hub={hub({
          cameras: [],
          coverage: { watching: 0, attention: 0, total: 0 },
          helper: {
            state: 'not_installed',
            agentId: null,
            version: null,
            lastHeartbeatAt: null,
            nextAction: { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' },
          },
        })}
        canManage
        helperSetupEnabled={false}
      />,
    );

    // Browser capture was retired: the empty state names the one way forward
    // (the page's Add camera) instead of a webcam that no longer exists.
    expect(
      screen.getByText('Choose Add camera to ask ProcureMate to switch camera setup on for you.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/webcam|laptop|tablet|this device/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /get procuremate desktop/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /use this device/i })).not.toBeInTheDocument();
  });

  it.each([true, false])(
    'gives staff a next step they can take with no cameras (setup enabled: %s)',
    (helperSetupEnabled) => {
      // Staff have no Add camera button, and /camera/connect sends them back here.
      render(
        <WatchPanel
          hub={hub({
            cameras: [],
            coverage: { watching: 0, attention: 0, total: 0 },
            helper: {
              state: 'not_installed',
              agentId: null,
              version: null,
              lastHeartbeatAt: null,
              nextAction: { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' },
            },
          })}
          canManage={false}
          helperSetupEnabled={helperSetupEnabled}
        />,
      );

      expect(screen.getByText('Ask an owner or manager to add a camera.')).toBeInTheDocument();
      expect(screen.queryByText(/get procuremate desktop|choose add camera/i)).toBeNull();
    },
  );

  it('sends a workspace whose only camera is a retired webcam to remove it and add a camera', () => {
    // The hub reads a retired browser camera as `error`. Nothing can fix it, so the
    // panel must neither call it a fault to troubleshoot nor a camera awaiting setup.
    const retired = camera({
      connectionType: 'webcam',
      state: 'error',
      pill: { label: 'Retired', tone: 'is-warn', showsLastEvent: false },
      rediscoverable: false,
    });
    const { rerender } = render(
      <WatchPanel hub={hub({ cameras: [retired] })} canManage helperSetupEnabled={false} />,
    );

    expect(
      screen.getByRole('heading', { name: /no cameras are connected yet/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Webcams and phones used as cameras in a web browser are no longer supported. Remove the retired camera under Manage, then choose Add camera.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/needs attention|still needs setup/i)).toBeNull();

    rerender(
      <ConfirmDialogProvider>
        <WatchPanel hub={hub({ cameras: [retired] })} canManage={false} />
      </ConfirmDialogProvider>,
    );
    expect(
      screen.getByText(
        'Webcams and phones used as cameras in a web browser are no longer supported. Ask an owner or manager to remove the retired camera and add a camera.',
      ),
    ).toBeInTheDocument();
  });

  it('does not count a retired webcam among the cameras that need attention', () => {
    const retired = camera({
      id: 'c-retired',
      connectionType: 'webcam',
      state: 'error',
      pill: { label: 'Retired', tone: 'is-warn', showsLastEvent: false },
      rediscoverable: false,
    });
    const broken = camera({ id: 'c-broken', state: 'error' });
    const cameras = [camera(), broken, retired];
    const { rerender } = render(<WatchPanel hub={hub({ cameras })} canManage />);

    expect(
      screen.getByText(
        '1 camera needs attention. Webcams and phones used as cameras in a web browser are no longer supported, so remove the retired camera under Manage.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/2 cameras need attention|the rest are still watching/i)).toBeNull();

    rerender(
      <ConfirmDialogProvider>
        <WatchPanel hub={hub({ cameras })} canManage={false} />
      </ConfirmDialogProvider>,
    );
    expect(
      screen.getByText(
        '1 camera needs attention. Webcams and phones used as cameras in a web browser are no longer supported, so ask an owner or manager to remove the retired camera.',
      ),
    ).toBeInTheDocument();
  });

  it('points an empty location without a camera runtime at ProcureMate Desktop, not a webcam', () => {
    render(
      <WatchPanel
        hub={hub({
          cameras: [],
          coverage: { watching: 0, attention: 0, total: 0 },
          helper: {
            state: 'not_installed',
            agentId: null,
            version: null,
            lastHeartbeatAt: null,
            nextAction: { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' },
          },
        })}
        canManage
      />,
    );

    expect(screen.getByText(/get procuremate desktop/i)).toBeInTheDocument();
    expect(screen.queryByText(/webcam|this device/i)).not.toBeInTheDocument();
  });

  it('reads as a reward when every camera is watching', () => {
    render(<WatchPanel hub={hub()} canManage />);
    expect(screen.getByRole('heading', { name: /your camera is watching/i })).toBeInTheDocument();
    expect(screen.getByText(/monitoring is active/i)).toBeInTheDocument();
    expect(screen.getByText(/proposed inventory updates for review/i)).toBeInTheDocument();
    expect(document.querySelector('.cam-watch.is-clear')).not.toBeNull();
  });

  it('leads with the helper when the helper is why nothing is watching', () => {
    // One dead helper takes every camera with it, so naming the cameras first would
    // send the user round fixing symptoms.
    render(
      <WatchPanel
        hub={hub({
          helper: {
            state: 'offline',
            agentId: 'a1',
            version: '0.1.11',
            lastHeartbeatAt: '2026-01-01T00:00:00Z',
            nextAction: { kind: 'recheck', label: 'Check again' },
          },
          cameras: [camera({ state: 'error' })],
        })}
        canManage
      />,
    );
    expect(
      screen.getByRole('heading', { name: /nothing is being watched right now/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/stopped reporting/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /check again/i })).not.toBeInTheDocument();
    expect(document.querySelector('.cam-watch.is-clear')).toBeNull();
  });

  it('says the camera is watching but can’t name products while AI credit is used up', () => {
    // One workspace fact stops every camera naming products; it is named once here.
    render(<WatchPanel hub={hub({ aiCreditExhausted: true })} canManage />);
    expect(
      screen.getByRole('heading', { name: 'Your camera is watching, but it can’t name products.' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/AI credit is used up/i)).toBeInTheDocument();
    expect(screen.getByText(/waits in Review/i)).toBeInTheDocument();
    expect(screen.getByText(/Add AI credit/i)).toBeInTheDocument();
    expect(screen.queryByText(/needs attention/i)).not.toBeInTheDocument();
    expect(document.querySelector('.cam-watch.is-clear')).toBeNull();
  });

  it('counts every watching camera that can’t name products, and tells staff who adds credit', () => {
    render(
      <WatchPanel
        hub={hub({
          aiCreditExhausted: true,
          cameras: [camera(), camera({ id: 'c2' }), camera({ id: 'c3' })],
        })}
        canManage={false}
      />,
    );
    expect(
      screen.getByRole('heading', {
        name: 'All 3 cameras are watching, but they can’t name products.',
      }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Ask an owner or manager to add AI credit/i)).toBeInTheDocument();
  });

  it('leads with cameras that need attention and still names used-up credit', () => {
    render(
      <WatchPanel
        hub={hub({
          aiCreditExhausted: true,
          cameras: [camera(), camera({ id: 'c2', state: 'error' })],
        })}
        canManage
      />,
    );
    expect(
      screen.getByText('1 camera needs attention. The rest are still watching.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/AI credit is used up/i);
    expect(document.querySelector('.cam-watch.is-clear')).toBeNull();
  });

  it('counts partial coverage without claiming all-clear', () => {
    render(
      <WatchPanel
        hub={hub({ cameras: [camera(), camera({ id: 'c2', state: 'error' })] })}
        canManage
      />,
    );
    expect(
      screen.getByRole('heading', { name: /1 of 2 cameras are watching/i }),
    ).toBeInTheDocument();
    expect(document.querySelector('.cam-watch.is-clear')).toBeNull();
  });

  it('draws the strip only once it means something', () => {
    // A single unfilled segment reads as a stalled progress bar, so one camera gets
    // the sentence and the legend instead.
    const { container: one } = render(<WatchPanel hub={hub()} canManage />);
    expect(one.querySelector('.cam-strip')).toBeNull();
    expect(screen.getByText(/1 of 1 camera watching/i)).toBeInTheDocument();

    const { container: two } = render(
      <WatchPanel
        hub={hub({ cameras: [camera(), camera({ id: 'c2', state: 'error' })] })}
        canManage
      />,
    );
    expect(two.querySelectorAll('.cam-strip-seg')).toHaveLength(2);
    expect(two.querySelectorAll('.cam-strip-seg.is-watching')).toHaveLength(1);
  });

  it('does not draw a strip segment for a dismissed discovery', () => {
    const dismissed = camera({ id: 'dismissed', state: 'needs_setup', room: null });
    const { container } = render(
      <WatchPanel
        hub={hub({
          cameras: [camera(), camera({ id: 'c2', state: 'error' })],
          dismissedCameras: [dismissed],
          coverage: { watching: 1, attention: 1, total: 2 },
        })}
        canManage
      />,
    );

    expect(container.querySelectorAll('.cam-strip-seg')).toHaveLength(2);
  });

  it('offers staff no management actions', () => {
    render(<WatchPanel hub={hub({ totalPendingReviews: 3 })} canManage={false} />);
    expect(screen.queryByRole('link', { name: /add a camera/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /review/i })).not.toBeInTheDocument();
  });

  it('never reads all-clear while an installed helper has stopped reporting', () => {
    // /api/cron/helper-health emails the org for exactly this state. If the panel says
    // "we will tell you if that stops" at the same moment, the two surfaces disagree
    // about the same fact — and the reassuring one is the lie.
    const { container } = render(
      <WatchPanel
        hub={hub({
          helper: {
            state: 'offline',
            agentId: 'a1',
            version: '0.1.11',
            lastHeartbeatAt: new Date().toISOString(),
            nextAction: null,
          },
        })}
        canManage
      />,
    );
    expect(screen.queryByText(/we will tell you if that stops/i)).not.toBeInTheDocument();
    expect(screen.getByText(/camera runtime has stopped reporting/i)).toBeInTheDocument();
    expect(container.querySelector('.cam-watch.is-clear')).toBeNull();
  });

  it('reports a stopped helper even before any camera is added', () => {
    render(
      <WatchPanel
        hub={hub({
          cameras: [],
          coverage: { watching: 0, attention: 0, total: 0 },
          helper: {
            state: 'offline',
            agentId: 'a1',
            version: '0.1.11',
            lastHeartbeatAt: new Date().toISOString(),
            nextAction: null,
          },
        })}
        canManage
      />,
    );
    expect(screen.getByText(/camera runtime has stopped reporting/i)).toBeInTheDocument();
  });

  it('explains that an old revoked helper must be updated before pairing', () => {
    render(
      <WatchPanel
        hub={hub({
          cameras: [],
          coverage: { watching: 0, attention: 0, total: 0 },
          helper: {
            state: 'revoked',
            agentId: 'a1',
            version: '0.1.11',
            lastHeartbeatAt: '2026-01-01T00:00:00Z',
            nextAction: {
              kind: 'link',
              label: 'Update ProcureMate Desktop first',
              href: '/desktop',
            },
          },
        })}
        canManage
      />,
    );

    expect(screen.getByText(/disconnected and is out of date/i)).toBeInTheDocument();
    expect(
      screen.getByText(
        /Update it on the facility computer, then reconnect this workspace. In ProcureMate Desktop, choose Check for updates/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Open it, update it/)).toBeNull();
  });

  it('points an out-of-date runtime at the Desktop update that exists', () => {
    // The runtime has no "Update now" button; the update lives in Desktop's own menu.
    render(
      <WatchPanel
        hub={hub({
          cameras: [],
          coverage: { watching: 0, attention: 0, total: 0 },
          helper: {
            state: 'update_required',
            agentId: 'a1',
            version: '0.2.4',
            lastHeartbeatAt: new Date().toISOString(),
            nextAction: {
              kind: 'link',
              label: 'Update ProcureMate Desktop',
              href: '/desktop',
            },
          },
        })}
        canManage
      />,
    );

    expect(
      screen.getByText(
        /The camera runtime needs a newer version\. In ProcureMate Desktop, choose Check for updates… from the tray icon \(Windows\) or the ProcureMate menu \(Mac\)\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Update now/)).toBeNull();
    expect(screen.queryByText(/Open it and choose/)).toBeNull();
  });

  it('says when the helper last reported, not just that it stopped', async () => {
    // The decisive fact when the helper's own window says "Running / Linked" without
    // naming the workspace: a gap of days means this workspace has not had a helper
    // in days, so the one on the desk belongs to another account. "Stopped reporting"
    // alone reads identically whether the gap is four minutes or ten days.
    render(
      <WatchPanel
        hub={hub({
          helper: {
            state: 'offline',
            agentId: 'a1',
            version: '0.1.11',
            lastHeartbeatAt: new Date(Date.now() - 10 * 24 * 3600_000).toISOString(),
            nextAction: { kind: 'recheck', label: 'Check again' },
          },
          cameras: [camera({ state: 'error' })],
        })}
        canManage
      />,
    );
    expect(await screen.findByText(/last reported 10d ago/i)).toBeInTheDocument();
    expect(screen.getByText(/v0\.1\.11/)).toBeInTheDocument();
  });

  it('does not report a camera runtime that was never installed as stopped', () => {
    // Nothing has stopped when no runtime was ever installed, so `not_installed`
    // must NOT outrank the all-clear the way a stopped helper does.
    render(
      <WatchPanel
        hub={hub({
          helper: {
            state: 'not_installed',
            agentId: null,
            version: null,
            lastHeartbeatAt: null,
            nextAction: null,
          },
        })}
        canManage
      />,
    );
    expect(screen.getByText(/monitoring is active/i)).toBeInTheDocument();
    expect(screen.queryByText(/get procuremate desktop/i)).not.toBeInTheDocument();
  });
});
