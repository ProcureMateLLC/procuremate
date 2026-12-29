import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { ToastProvider } from '@/components/ui/toast';
import { buildCameraHub } from '@/lib/cameras/camera-hub';
import { homeCameraLayout, homeCameraViews } from '@/lib/cameras/home-camera-grid';
import { CameraMonitoringHub } from '../../camera/_components/camera-monitoring-hub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

/**
 * Home widens its camera row from the page (PM-643), before the client hub renders.
 * The page and the hub's grid must never disagree about which camera counts are laid
 * out in threes, so this renders the real hub, with cameras it shows no tile for, and
 * compares its grid with the shared rule.
 */
const now = new Date('2026-10-22T14:00:00Z');
const camera = {
  roomId: 'r',
  status: 'active',
  connectionType: 'rtsp',
  agentRef: 'a',
  lastSeenAt: now.toISOString(),
} as const;

function homeHub(liveTiles: number) {
  return buildCameraHub({
    now,
    minimumAgentVersion: '0.2.0',
    hostedInferenceEnabled: true,
    agents: [{ id: 'a', status: 'paired', version: '0.2.0', lastHeartbeatAt: now.toISOString() }],
    cameras: [
      ...Array.from({ length: liveTiles }, (_, index) => ({
        ...camera,
        id: `camera-${index + 1}`,
        createdAt: new Date(Date.parse('2026-10-01T00:00:00Z') + index * 1000).toISOString(),
      })),
      // Neither gets a live tile: one has no room yet, one is a retired browser camera.
      { ...camera, id: 'unassigned', roomId: null, status: 'pending' },
      { ...camera, id: 'webcam', connectionType: 'webcam', agentRef: null },
    ],
    rooms: [{ id: 'r', name: 'Pantry' }],
    latestInferences: [],
    pendingReviewCounts: {},
  });
}

describe('Home camera row and the hub grid', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 9, 10])(
    'agree on the layout for %i live camera tiles',
    (liveTiles) => {
      const hub = homeHub(liveTiles);
      expect(homeCameraViews(hub.cameras)).toHaveLength(liveTiles);

      render(
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <ConfirmDialogProvider>
              <CameraMonitoringHub
                presentation="home"
                organizationId="org-1"
                hub={hub}
                canManage
                helperSetupEnabled={false}
                monitoringBlocked={false}
              />
            </ConfirmDialogProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );

      const grid = screen
        .getByRole('region', { name: 'Room camera views' })
        .querySelector('.cam-live-grid');
      expect(grid).toHaveAttribute('data-home-count', String(liveTiles));
      expect(grid).toHaveAttribute('data-home-layout', homeCameraLayout(liveTiles) ?? undefined);
    },
  );
});
