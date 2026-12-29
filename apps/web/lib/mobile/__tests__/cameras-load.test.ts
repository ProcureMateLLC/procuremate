import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';

const mocks = vi.hoisted(() => ({
  loadCameraHub: vi.fn(),
}));

vi.mock('@/lib/cameras/camera-hub-load', () => ({ loadCameraHub: mocks.loadCameraHub }));
// The same server policy the web /camera page reads; pinned so the test proves
// the loader forwards it rather than inventing its own thresholds.
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.2.0',
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
  },
}));

import { loadMobileCameraStatus } from '../cameras-load';

const NOW = '2026-09-02T12:00:00.000Z';
const sb = { from: vi.fn() };

const hub: CameraHubModel = {
  helper: {
    state: 'offline',
    agentId: '11111111-1111-4111-8111-111111111111',
    version: '0.2.0',
    lastHeartbeatAt: '2026-09-02T10:00:00.000Z',
    nextAction: { kind: 'recheck', label: 'Check again' },
  },
  helpers: [],
  multipleHelpersOnline: false,
  cameras: [
    {
      id: '66666666-6666-4666-8666-666666666666',
      label: 'Supply shelf',
      identity: null,
      connectionType: 'rtsp',
      state: 'error',
      pill: { label: 'Not responding · last event 2h ago', tone: 'is-warn', showsLastEvent: true },
      room: { id: '44444444-4444-4444-8444-444444444444', name: 'Supply' },
      lastSeenAt: '2026-09-02T10:00:00.000Z',
      latestInferenceAt: '2026-09-02T10:00:00.000Z',
      pendingReviewCount: 1,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'recheck', label: 'Check again' },
      rediscoverable: true,
      clipConsentNeeded: false,
    },
  ],
  dismissedCameras: [],
  assignableRooms: [],
  roomCount: 1,
  inferenceDisabled: false,
  inferenceDisabledReason: null,
  coverage: { watching: 0, attention: 1, total: 1 },
  totalPendingReviews: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadCameraHub.mockResolvedValue(hub);
});

describe('loadMobileCameraStatus', () => {
  it('reads the hub exactly as the web camera page does, at the server clock, then maps it', async () => {
    const status = await loadMobileCameraStatus(sb as never, 'org-1', NOW, {
      helperSetupEnabled: true,
    });

    expect(mocks.loadCameraHub).toHaveBeenCalledTimes(1);
    expect(mocks.loadCameraHub).toHaveBeenCalledWith(
      sb,
      'org-1',
      '0.2.0',
      { enabled: true, reason: null },
      new Date(NOW),
    );
    expect(status).toEqual({
      generatedAt: NOW,
      helper: {
        state: 'offline',
        tone: 'is-warn',
        label: 'Offline',
        title: 'Camera runtime is not reporting',
        description:
          'Turn on the facility computer and open the camera runtime. Monitoring resumes when it reconnects.',
        version: '0.2.0',
        lastSeenAt: '2026-09-02T10:00:00.000Z',
      },
      cameras: [
        {
          id: '66666666-6666-4666-8666-666666666666',
          label: 'Supply shelf',
          roomId: '44444444-4444-4444-8444-444444444444',
          roomName: 'Supply',
          state: 'error',
          pill: { label: 'Not responding · last event 2h ago', tone: 'is-warn' },
          lastSeenAt: '2026-09-02T10:00:00.000Z',
          latestEventAt: '2026-09-02T10:00:00.000Z',
          pendingReviewCount: 1,
          unrecognizedCount: 0,
          lastError: null,
        },
      ],
      coverage: { watching: 0, attention: 1, total: 1 },
      totalPendingReviews: 1,
      inferenceDisabled: false,
    });
  });

  it('withholds the runtime line when the session is outside the helper rollout gate', async () => {
    const status = await loadMobileCameraStatus(sb as never, 'org-1', NOW, {
      helperSetupEnabled: false,
    });

    expect(status.helper).toBeNull();
    expect(status.cameras).toHaveLength(1);
  });

  it('surfaces a failed hub read instead of a status that pretends nothing is wrong', async () => {
    mocks.loadCameraHub.mockRejectedValueOnce(new Error('Camera status could not be loaded'));

    await expect(
      loadMobileCameraStatus(sb as never, 'org-1', NOW, { helperSetupEnabled: true }),
    ).rejects.toThrow('Camera status could not be loaded');
  });
});
