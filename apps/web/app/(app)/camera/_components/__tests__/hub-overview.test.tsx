// Hub overview surfaces (WatchPanel + HelperStatusCard): guards against the
// same action rendering twice on the /camera overview. Named for what it
// covers, not for a component — there is no "camera-overview-actions" file.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { buildCameraHub, type CameraHubModel } from '@/lib/cameras/camera-hub';
import { HelperStatusCard } from '../helper-status-card';
import { WatchPanel } from '../watch-panel';

// A stub that names its target. The point of a per-row Disconnect is WHICH
// machine it cuts off, so the assertions below read the id back out of it.
vi.mock('../revoke-helper-button', () => ({
  RevokeHelperButton: ({ agentId }: { agentId: string }) => (
    <button type="button">Disconnect runtime {agentId}</button>
  ),
}));

const emptyHub: CameraHubModel = {
  helper: {
    state: 'not_installed',
    agentId: null,
    version: null,
    lastHeartbeatAt: null,
    nextAction: { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' },
  },
  helpers: [],
  multipleHelpersOnline: false,
  cameras: [],
  assignableRooms: [],
  roomCount: 0,
  coverage: { watching: 0, attention: 0, total: 0 },
  totalPendingReviews: 0,
  inferenceDisabled: false,
  inferenceDisabledReason: null,
};

// The #612 shape: the Mac the operator is looking at, and an old Windows
// install nobody remembered, heartbeating half a second apart.
const MAC: CameraHubModel['helpers'][number] = {
  agentId: '11111111-1111-4111-8111-111111111111',
  version: '0.1.29',
  lastHeartbeatAt: '2026-08-20T12:00:00.000Z',
  state: 'online',
  ownedCameraCount: 2,
};
const OLD_WINDOWS: CameraHubModel['helpers'][number] = {
  agentId: '22222222-2222-4222-8222-222222222222',
  version: '0.1.16',
  lastHeartbeatAt: '2026-08-20T11:59:59.500Z',
  state: 'online',
  ownedCameraCount: 0,
};

function onlineHeadline(row: CameraHubModel['helpers'][number]): CameraHubModel['helper'] {
  return {
    state: 'online',
    agentId: row.agentId,
    version: row.version,
    lastHeartbeatAt: row.lastHeartbeatAt,
    nextAction: null,
  };
}

describe('Monitoring sentence with autonomous mode (PM-497)', () => {
  const now = new Date('2026-10-22T20:31:00Z');
  const watching = (pendingReviewCounts: Record<string, number>) =>
    buildCameraHub({
      now,
      minimumAgentVersion: '0.2.0',
      hostedInferenceEnabled: true,
      agents: [{ id: 'a', status: 'paired', version: '0.2.0', lastHeartbeatAt: now.toISOString() }],
      cameras: [
        {
          id: 'c',
          roomId: 'r',
          status: 'active',
          connectionType: 'rtsp',
          agentRef: 'a',
          lastSeenAt: now.toISOString(),
        },
      ],
      rooms: [{ id: 'r', name: 'Pantry' }],
      latestInferences: [],
      pendingReviewCounts,
    });

  it('says every change waits for review while the mode is off', () => {
    render(<WatchPanel hub={watching({})} canManage helperSetupEnabled />);
    expect(screen.getByText(/appear as proposed inventory updates for review/)).toBeInTheDocument();
  });

  it('says clear changes update counts on their own while it is on', () => {
    const { unmount } = render(
      <WatchPanel hub={watching({})} canManage helperSetupEnabled countsUpdateAutomatically />,
    );
    expect(
      screen.getByText(/Clear changes update counts automatically and show in Activity/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/proposed inventory updates for review/)).not.toBeInTheDocument();
    unmount();

    render(
      <WatchPanel
        hub={watching({ c: 2 })}
        canManage
        helperSetupEnabled
        countsUpdateAutomatically
      />,
    );
    expect(
      screen.getByText(
        'Monitoring is active. Clear changes update counts automatically; the rest are waiting for review.',
      ),
    ).toBeInTheDocument();
  });
});

describe('Camera overview actions', () => {
  it('leaves empty-state camera setup to the page header', () => {
    render(<WatchPanel hub={emptyHub} canManage helperSetupEnabled />);

    expect(screen.queryByRole('link', { name: /add a camera/i })).not.toBeInTheDocument();
  });

  it('does not offer a legacy installer download for a healthy camera runtime', () => {
    render(
      <HelperStatusCard
        helper={onlineHeadline(MAC)}
        helpers={[MAC]}
        multipleHelpersOnline={false}
        canManage
        configuredCameraCount={1}
        watchingCameraCount={1}
      />,
    );

    expect(screen.queryByRole('link', { name: /legacy helper/i })).not.toBeInTheDocument();
  });

  it('keeps the single-helper card as it was, with one Disconnect aimed at that row', () => {
    render(
      <HelperStatusCard
        helper={onlineHeadline(MAC)}
        helpers={[MAC]}
        multipleHelpersOnline={false}
        canManage
        configuredCameraCount={2}
        watchingCameraCount={2}
      />,
    );

    expect(screen.getByText('Runtime version')).toBeInTheDocument();
    expect(screen.getByText('v0.1.29')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: /paired camera runtimes/i })).not.toBeInTheDocument();
    const disconnects = screen.getAllByRole('button', { name: /disconnect runtime/i });
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toHaveTextContent(MAC.agentId);
  });

  it('lists every paired helper with its own version and Disconnect when two are online', () => {
    render(
      <HelperStatusCard
        helper={onlineHeadline(MAC)}
        helpers={[MAC, OLD_WINDOWS]}
        multipleHelpersOnline
        canManage
        configuredCameraCount={2}
        watchingCameraCount={2}
      />,
    );

    // The headline can no longer say which machine it describes, so the single
    // "Runtime version" fact gives way to one row per machine — and the card
    // reads as something to act on, not as a healthy "Online".
    expect(screen.queryByText('Runtime version')).not.toBeInTheDocument();
    expect(screen.getByText('2 online')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /2 camera runtimes are online/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Keep inventory counting on one computer per camera/i),
    ).toBeInTheDocument();

    const rows = within(screen.getByRole('list', { name: /paired camera runtimes/i })).getAllByRole(
      'listitem',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Camera runtime v0.1.29');
    expect(rows[0]).toHaveTextContent('2 cameras');
    expect(within(rows[0]!).getByRole('button', { name: /disconnect runtime/i })).toHaveTextContent(
      MAC.agentId,
    );
    expect(rows[1]).toHaveTextContent('Camera runtime v0.1.16');
    expect(rows[1]).toHaveTextContent('no cameras');
    expect(within(rows[1]!).getByRole('button', { name: /disconnect runtime/i })).toHaveTextContent(
      OLD_WINDOWS.agentId,
    );
    // Exactly one per row — never a third wired to the headline's coin-toss id.
    expect(screen.getAllByRole('button', { name: /disconnect runtime/i })).toHaveLength(2);
  });

  it('marks the runtime inside this Desktop window as this computer', () => {
    render(
      <HelperStatusCard
        helper={onlineHeadline(MAC)}
        helpers={[MAC, OLD_WINDOWS]}
        multipleHelpersOnline
        canManage
        configuredCameraCount={2}
        watchingCameraCount={2}
        thisComputerAgentId={OLD_WINDOWS.agentId.toUpperCase()}
      />,
    );
    const rows = within(screen.getByRole('list', { name: /paired camera runtimes/i })).getAllByRole(
      'listitem',
    );
    expect(within(rows[0]!).queryByText('This computer')).not.toBeInTheDocument();
    expect(within(rows[1]!).getByText('This computer')).toHaveClass('pm-pill', 'is-aqua');
  });

  it('shows staff the roster without any Disconnect control', () => {
    render(
      <HelperStatusCard
        helper={onlineHeadline(MAC)}
        helpers={[MAC, OLD_WINDOWS]}
        multipleHelpersOnline
        canManage={false}
        configuredCameraCount={2}
        watchingCameraCount={2}
      />,
    );

    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
