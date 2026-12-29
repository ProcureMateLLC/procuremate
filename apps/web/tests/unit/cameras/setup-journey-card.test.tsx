import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SetupJourneyCard } from '@/app/(app)/camera/_components/setup-journey-card';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';

// The page renders this card only while the helper is ONLINE (outages belong to
// WatchPanel), so every fixture here has an online helper — the card no longer
// carries offline/update copy at all.
function hub(overrides: Partial<CameraHubModel> = {}): CameraHubModel {
  const lastHeartbeatAt = new Date().toISOString();
  return {
    helper: {
      state: 'online',
      agentId: 'agent-1',
      version: '0.1.11',
      lastHeartbeatAt,
      nextAction: null,
    },
    helpers: [
      {
        agentId: 'agent-1',
        version: '0.1.11',
        lastHeartbeatAt,
        state: 'online',
        ownedCameraCount: 0,
      },
    ],
    multipleHelpersOnline: false,
    cameras: [],
    assignableRooms: [],
    roomCount: 0,
    coverage: { watching: 0, attention: 0, total: 0 },
    totalPendingReviews: 0,
    inferenceDisabled: false,
    inferenceDisabledReason: null,
    ...overrides,
  };
}

function camera(overrides: Partial<CameraHubModel['cameras'][number]> = {}) {
  return {
    id: 'cam-1',
    label: 'Front shelf',
    identity: null,
    connectionType: 'rtsp',
    state: 'monitoring' as const,
    pill: { label: 'Watching', tone: 'is-pos' as const, showsLastEvent: false },
    room: { id: 'room-1', name: 'Supply' },
    lastSeenAt: null,
    latestInferenceAt: null,
    pendingReviewCount: 0,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: null,
    rediscoverable: true,
    clipConsentNeeded: false,
    ...overrides,
  };
}

describe('SetupJourneyCard', () => {
  it('never tells an online helper to install itself', () => {
    // The bug this card replaces: the old empty state was a constant, so it
    // rendered install INSTRUCTIONS directly under a "Helper online" pill.
    // Step 1 stays platform-neutral because an online runtime can be either the
    // embedded desktop app or the supported standalone migration surface. What
    // must not appear is an instruction body telling it to install itself.
    render(<SetupJourneyCard hub={hub()} />);
    expect(screen.getByText('Connect camera runtime')).toBeTruthy();
    expect(screen.queryByText('Install ProcureMate Desktop')).toBeNull();
    expect(screen.queryByText(/install it on one computer/i)).toBeNull();
    expect(screen.queryByText(/install the latest helper/i)).toBeNull();
  });

  it('does not advance setup for a dismissed-only discovery', () => {
    render(
      <SetupJourneyCard
        hub={hub({
          cameras: [],
          dismissedCameras: [camera({ state: 'needs_setup', room: null })],
        })}
      />,
    );

    expect(screen.getByText(/camera runtime is connected and scanning/i)).toBeTruthy();
    expect(screen.queryByText(/choose which room each camera watches/i)).toBeNull();
  });

  it('describes the real final step: room plus a required drawn watch area (PM-450)', () => {
    render(
      <SetupJourneyCard hub={hub({ cameras: [camera({ state: 'needs_setup', room: null })] })} />,
    );

    expect(screen.getByText(/selected shelf area/i)).toBeTruthy();
    expect(screen.getByText(/proposed inventory updates for review/i)).toBeTruthy();
    // Drawing is required now — the copy must not promise it can be skipped and
    // adjusted later, and the old adjust-later phrasing must stay gone.
    expect(screen.getByText(/setup can’t finish without one/i)).toBeTruthy();
    expect(screen.queryByText(/mark its one inventory area/i)).toBeNull();
    expect(screen.queryByText(/any time after setup/i)).toBeNull();
  });

  it('does not duplicate the page-level camera actions', () => {
    const { container } = render(<SetupJourneyCard hub={hub()} />);
    expect(container.querySelectorAll('a')).toHaveLength(0);
  });

  it('disappears once setup is complete', () => {
    const { container } = render(<SetupJourneyCard hub={hub({ cameras: [camera()] })} />);
    expect(container.firstChild).toBeNull();
  });

  it('ends with counting the shelf once a camera watches a room nobody has counted', () => {
    render(
      <SetupJourneyCard
        hub={hub({ cameras: [camera({ id: 'cam 1' })] })}
        countedRoomIds={['other-room']}
      />,
    );

    expect(screen.getByText('Four steps. ProcureMate keeps your place as you go.')).toBeTruthy();
    expect(screen.getByText(/Count what’s on the shelf/).textContent).toContain('(current)');
    expect(screen.getByText(/starts from the right numbers/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Count Supply' });
    expect(link.getAttribute('href')).toBe('/camera/cam%201/starting-stock');
  });

  it('shows counting as a later step while setup is still under way', () => {
    render(
      <SetupJourneyCard
        hub={hub({ cameras: [camera({ state: 'needs_setup', room: null })] })}
        countedRoomIds={[]}
      />,
    );

    expect(screen.getByText(/Count what’s on the shelf/).textContent).not.toContain('(current)');
    expect(screen.getByText(/selected shelf area/i)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('disappears once every watched room is counted, and without the counts', () => {
    const counted = render(
      <SetupJourneyCard hub={hub({ cameras: [camera()] })} countedRoomIds={['room-1']} />,
    );
    expect(counted.container.firstChild).toBeNull();
    counted.unmount();
    const unknown = render(
      <SetupJourneyCard hub={hub({ cameras: [camera()] })} countedRoomIds={null} />,
    );
    expect(unknown.container.firstChild).toBeNull();
  });

  it('keeps guiding a workspace whose only camera is a retired webcam', () => {
    // The hub reads a retired browser camera as `error` in its old room. The
    // runtime never found it and it can never watch, so it finishes no step.
    render(
      <SetupJourneyCard
        hub={hub({
          cameras: [
            camera({
              connectionType: 'webcam',
              state: 'error',
              pill: { label: 'Retired', tone: 'is-warn', showsLastEvent: false },
              rediscoverable: false,
            }),
          ],
        })}
      />,
    );

    expect(screen.getByText('Find your cameras')).toBeTruthy();
    expect(screen.getByText(/camera runtime is connected and scanning/i)).toBeTruthy();
  });
});
