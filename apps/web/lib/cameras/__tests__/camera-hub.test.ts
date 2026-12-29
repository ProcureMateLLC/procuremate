import { describe, expect, it } from 'vitest';
import {
  buildCameraHub,
  buildWatchPill,
  CAMERA_CONDITION_PRECEDENCE,
  countConfiguredCameras,
  roomsWithNetworkCamera,
  strongestCameraCondition,
  withCameraMonitoringStatus,
  type CameraHubInput,
} from '../camera-hub';

const NOW = new Date('2026-07-30T12:00:00.000Z');

describe('withCameraMonitoringStatus', () => {
  it('keeps plan-denied cameras out of watching coverage even while a local live snapshot remains', () => {
    const cloud = buildCameraHub(input());
    const denied = withCameraMonitoringStatus(
      cloud,
      [{ cameraId: 'camera-1', state: 'live' }],
      true,
    );
    expect(denied.coverage.watching).toBe(0);
    expect(denied.cameras[0]).toMatchObject({
      pill: { label: 'Monitoring paused by plan' },
      nextAction: { href: '/settings?tab=billing' },
      pendingReviewCount: 2,
    });
    expect(withCameraMonitoringStatus(cloud, [], false)).toBe(cloud);
  });

  it('keeps a retired browser camera retired while the plan blocks monitoring', () => {
    // A bigger allowance cannot bring a retired camera back, so the plan copy and its
    // billing link would send the manager to fix the wrong thing.
    const cloud = buildCameraHub(
      input({
        cameras: [
          {
            id: 'browser-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'webcam',
            agentRef: null,
            lastSeenAt: null,
          },
        ],
        latestInferences: [],
      }),
    );
    const denied = withCameraMonitoringStatus(cloud, [], true);
    expect(denied.cameras[0]).toMatchObject({ pill: { label: 'Retired' }, nextAction: null });
  });

  it('keeps the plan explanation after the last decoded frame becomes stale', () => {
    const original = input();
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const stale = buildCameraHub({
      ...original,
      now: later,
      agents: original.agents.map((agent) => ({
        ...agent,
        lastHeartbeatAt: later.toISOString(),
      })),
    });
    expect(stale.cameras[0]?.pill.label).toContain('Not responding');
    for (const cloud of [buildCameraHub(original), stale]) {
      const denied = withCameraMonitoringStatus(cloud, [], true);
      expect(denied.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
      expect(denied.cameras[0]).toMatchObject({
        pill: { label: 'Monitoring paused by plan', showsLastEvent: false },
        nextAction: { href: '/settings?tab=billing', label: 'Check camera allowance' },
        room: { id: 'room-1', name: 'Supply room' },
        pendingReviewCount: 2,
      });
      expect(denied.totalPendingReviews).toBe(cloud.totalPendingReviews);
    }
    // Restoring the allowance does not invent fresh video or erase the cloud fault.
    expect(withCameraMonitoringStatus(stale, [], false)).toBe(stale);
  });

  it.each([
    { status: 'paused', roomId: 'room-1', action: 'Resume monitoring' },
    { status: 'active', roomId: null, action: 'Finish setup' },
  ])(
    'preserves $status camera setup in $roomId while the plan blocks monitoring',
    ({ status, roomId, action }) => {
      const original = input();
      const cloud = buildCameraHub({
        ...original,
        cameras: original.cameras.map((camera) => ({ ...camera, status, roomId })),
      });
      expect(withCameraMonitoringStatus(cloud, [], true)).toBe(cloud);
      expect(cloud.cameras[0]?.nextAction?.label).toBe(action);
    },
  );
  it('removes an interrupted camera from watching coverage and names the same failure in its row', () => {
    const cloud = buildCameraHub(input());
    const observed = withCameraMonitoringStatus(cloud, [
      { cameraId: 'camera-1', state: 'stalled' },
    ]);
    expect(observed.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(observed.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Video interrupted', tone: 'is-warn' },
      pendingReviewCount: 2,
      room: { id: 'room-1', name: 'Supply room' },
    });
    expect(observed.totalPendingReviews).toBe(cloud.totalPendingReviews);
    expect(cloud.coverage.watching).toBe(1);
    expect(cloud.cameras[0]?.state).toBe('monitoring');
  });

  it('names a refused camera login in the row, matching the Desktop card (PM-573)', () => {
    const cloud = buildCameraHub(input());
    const observed = withCameraMonitoringStatus(cloud, [
      { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
    ]);
    expect(observed.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(observed.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Login needed', tone: 'is-warn' },
      pendingReviewCount: 2,
      nextAction: { kind: 'link', label: 'Open camera setup', href: '/camera/connect' },
    });
    expect(observed.cameras[0]?.lastError).toMatch(/refused its saved login/);
    expect(observed.cameras[0]?.lastError).toMatch(/unplug the camera for 10 seconds/);
    expect(observed.cameras[0]?.lastError).not.toMatch(/power and network/);
  });

  it('keeps the refused-login diagnosis actionable after cloud video becomes stale', () => {
    const original = input();
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const cloud = buildCameraHub({
      ...original,
      now: later,
      agents: original.agents.map((agent) => ({
        ...agent,
        lastHeartbeatAt: later.toISOString(),
      })),
    });
    expect(cloud.cameras[0]).toMatchObject({ state: 'error', lastError: null });
    expect(cloud.cameras[0]?.pill.label).toContain('Not responding');
    const diagnostic = { cameraId: 'camera-1', state: 'stalled' as const, loginNeeded: true };
    const observed = withCameraMonitoringStatus(cloud, [diagnostic]);
    expect(observed.cameras[0]).toMatchObject({
      pill: { label: 'Login needed', showsLastEvent: false },
      lastError: expect.stringContaining('refused its saved login'),
      nextAction: { kind: 'link', label: 'Open camera setup', href: '/camera/connect' },
      room: { id: 'room-1', name: 'Supply room' },
      pendingReviewCount: 2,
    });
    expect(observed.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(observed.totalPendingReviews).toBe(cloud.totalPendingReviews);
    expect(withCameraMonitoringStatus(cloud, [{ ...diagnostic, state: 'live' }])).toBe(cloud);
    expect(withCameraMonitoringStatus(cloud, [diagnostic], true).cameras[0]).toMatchObject({
      pill: { label: 'Monitoring paused by plan' },
      nextAction: { href: '/settings?tab=billing' },
    });
  });

  it('preserves a specific cloud fault when the local camera also needs its login corrected', () => {
    const cloud = buildCameraHub(
      input({
        latestInferences: [
          {
            cameraId: 'camera-1',
            capturedAt: '2026-07-30T11:58:00.000Z',
            status: 'error',
            error: 'Recognition model unavailable',
          },
        ],
      }),
    );
    expect(
      withCameraMonitoringStatus(cloud, [
        { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
      ]),
    ).toBe(cloud);
  });

  it.each(['paused', 'needs_setup'] as const)(
    'never resumes a cloud %s camera because of a local login refusal',
    (state) => {
      const cloud = buildCameraHub(input());
      cloud.cameras[0]!.state = state;
      expect(
        withCameraMonitoringStatus(cloud, [
          { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
        ]),
      ).toBe(cloud);
    },
  );

  it('waits for decoded video instead of counting a starting reader as watching', () => {
    const cloud = buildCameraHub(input());
    const observed = withCameraMonitoringStatus(cloud, [
      { cameraId: 'camera-1', state: 'starting' },
    ]);
    expect(observed.coverage.watching).toBe(0);
    expect(observed.cameras[0]?.pill.label).toBe('Waiting for video');
  });

  it('returns to the cloud status after fresh video resumes', () => {
    const cloud = buildCameraHub(input());
    withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: 'stalled' }]);
    expect(withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: 'live' }])).toBe(
      cloud,
    );
  });

  it.each(['paused', 'needs_setup', 'error'] as const)(
    'never overrides the cloud %s state with local video',
    (state) => {
      const cloud = buildCameraHub(input());
      cloud.cameras[0]!.state = state;
      for (const local of ['live', 'stalled', 'starting'] as const) {
        expect(withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: local }])).toBe(
          cloud,
        );
      }
    },
  );

  it('keeps browser status and unmatched or removed camera IDs unchanged', () => {
    const cloud = buildCameraHub(input());
    expect(withCameraMonitoringStatus(cloud, [])).toBe(cloud);
    expect(
      withCameraMonitoringStatus(cloud, [{ cameraId: 'another-workspace', state: 'stalled' }]),
    ).toBe(cloud);
    const removed = { ...cloud, cameras: [], dismissedCameras: cloud.cameras };
    expect(
      withCameraMonitoringStatus(removed, [
        { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
      ]),
    ).toBe(removed);
    expect(withCameraMonitoringStatus(removed, [], true)).toBe(removed);
  });
});

function input(overrides: Partial<CameraHubInput> = {}): CameraHubInput {
  return {
    now: NOW,
    minimumAgentVersion: '0.1.2',
    agents: [
      {
        id: 'agent-1',
        status: 'paired',
        version: '0.1.2',
        lastHeartbeatAt: '2026-07-30T11:59:00.000Z',
      },
    ],
    cameras: [
      {
        id: 'camera-1',
        roomId: 'room-1',
        status: 'active',
        connectionType: 'rtsp',
        agentRef: 'agent-1',
        lastSeenAt: '2026-07-30T11:59:00.000Z',
      },
    ],
    rooms: [{ id: 'room-1', name: 'Supply room' }],
    latestInferences: [
      {
        cameraId: 'camera-1',
        capturedAt: '2026-07-30T11:58:00.000Z',
        status: 'needs_review',
        error: null,
      },
    ],
    pendingReviewCounts: { 'camera-1': 2 },
    hostedInferenceEnabled: true,
    ...overrides,
  };
}

describe('buildCameraHub', () => {
  it.each([
    { resumed: '2026-07-30T11:59:30Z', failure: '2026-07-30T11:59:20Z' },
    { resumed: '2026-07-30T11:59:30Z', failure: '2026-07-30T11:59:30Z' },
    { resumed: '', failure: '2026-07-30T11:59:30Z' },
    { resumed: 'not a date', failure: '2026-07-30T11:59:30Z' },
  ])('waits for resume proof instead of reusing an old failure: %j', ({ resumed, failure }) => {
    const original = input();
    const waiting = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, version: '0.3.4' })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        monitoringResumedAt: resumed,
        lastCaptureFailureAt: failure,
        lastCaptureFailureReason: 'login_rejected',
      })),
    });
    expect(waiting.coverage.watching).toBe(0);
    expect(waiting.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Waiting for video' },
      nextAction: { kind: 'recheck', label: 'Check again' },
      pendingReviewCount: 2,
    });
    expect(waiting.cameras[0]?.lastError).toContain('Waiting for a fresh picture');
    expect(withCameraMonitoringStatus(waiting, [{ cameraId: 'camera-1', state: 'live' }])).toBe(
      waiting,
    );
  });

  it('shows a new failure after resume until a strictly newer decoded frame arrives', () => {
    const original = input();
    const failure = '2026-07-30T11:59:31.000Z';
    const resumed = {
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, version: '0.3.4' })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        monitoringResumedAt: '2026-07-30T11:59:30Z',
        lastCaptureFailureAt: failure,
      })),
    };
    for (const lastSeenAt of ['2026-07-30T11:59:00Z', failure]) {
      const interrupted = buildCameraHub({
        ...resumed,
        cameras: resumed.cameras.map((camera) => ({ ...camera, lastSeenAt })),
      });
      expect(interrupted.coverage.watching).toBe(0);
      expect(interrupted.cameras[0]?.pill.label).toBe('Video interrupted');
    }
    const recovered = buildCameraHub({
      ...resumed,
      cameras: resumed.cameras.map((camera) => ({
        ...camera,
        lastSeenAt: '2026-07-30T11:59:31.001Z',
      })),
    });
    expect(recovered.coverage.watching).toBe(1);
    expect(recovered.cameras[0]?.lastError).toBeNull();
  });

  it('keeps pre-pause video out of coverage until fresh proof follows resume', () => {
    const original = input();
    const resumed = {
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, version: '0.3.4' })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        monitoringResumedAt: '2026-07-30T11:59:30Z',
      })),
    };
    const waiting = buildCameraHub(resumed);
    expect(waiting.coverage.watching).toBe(0);
    expect(waiting.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Waiting for video' },
      nextAction: { kind: 'recheck', label: 'Check again' },
    });
    expect(withCameraMonitoringStatus(waiting, []).coverage.watching).toBe(0);
    expect(withCameraMonitoringStatus(waiting, [{ cameraId: 'camera-1', state: 'live' }])).toBe(
      waiting,
    );
    expect(
      withCameraMonitoringStatus(waiting, [{ cameraId: 'camera-1', state: 'stalled' }]).cameras[0]
        ?.pill.label,
    ).toBe('Video interrupted');
    expect(
      withCameraMonitoringStatus(waiting, [
        { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
      ]).cameras[0]?.pill.label,
    ).toBe('Login needed');
    const recovered = buildCameraHub({
      ...resumed,
      cameras: resumed.cameras.map((camera) => ({
        ...camera,
        lastSeenAt: '2026-07-30T11:59:31Z',
      })),
    });
    expect(recovered.coverage.watching).toBe(1);
    expect(recovered.cameras[0]?.lastSeenAt).toBe('2026-07-30T11:59:31Z');
  });

  it('gives older Desktop versions an update action instead of waiting for unsupported proof', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, version: '0.3.3' })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        monitoringResumedAt: '2026-07-30T11:59:30Z',
      })),
    });
    expect(hub.coverage.watching).toBe(0);
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
    });
    expect(hub.cameras[0]?.lastError).toContain('confirm fresh video');
  });

  it.each(['paused', 'discovered'])('keeps %s precedence after a resume marker', (status) => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({
        ...camera,
        status,
        lastReportedAt: NOW.toISOString(),
        monitoringResumedAt: '2026-07-30T11:59:30Z',
      })),
    });
    expect(hub.cameras[0]?.state).toBe(status === 'paused' ? 'paused' : 'needs_setup');
  });
  it.each(['2026-07-30T11:59:00.000Z', null])(
    'shows a reported capture failure before frame recency expires (last frame %s)',
    (lastSeenAt) => {
      const original = input();
      const hub = buildCameraHub({
        ...original,
        cameras: original.cameras.map((camera) => ({
          ...camera,
          lastSeenAt,
          lastCaptureFailureAt: '2026-07-30T11:59:00.000Z',
        })),
      });
      expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
      expect(hub.cameras[0]).toMatchObject({
        state: 'error',
        pill: { label: 'Video interrupted', tone: 'is-warn', showsLastEvent: false },
        nextAction: { kind: 'link', label: 'Check camera', href: '/camera/connect' },
        pendingReviewCount: 2,
        room: { id: 'room-1', name: 'Supply room' },
      });
      expect(hub.cameras[0]?.lastError).toContain('power and network');
      // A local snapshot alone cannot clear the server's latest failure.
      expect(withCameraMonitoringStatus(hub, [{ cameraId: 'camera-1', state: 'live' }])).toBe(hub);
      expect(withCameraMonitoringStatus(hub, [], true).cameras[0]?.pill.label).toBe(
        'Monitoring paused by plan',
      );
      expect(
        withCameraMonitoringStatus(hub, [
          { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
        ]).cameras[0],
      ).toMatchObject({
        pill: { label: 'Login needed' },
        nextAction: { label: 'Open camera setup', href: '/camera/connect' },
      });
    },
  );

  it('preserves a specific inference fault when video is also interrupted', () => {
    const original = input({
      latestInferences: [
        {
          cameraId: 'camera-1',
          capturedAt: '2026-07-30T11:58:00.000Z',
          status: 'error',
          error: 'Recognition model unavailable',
        },
      ],
    });
    const beforeFailure = buildCameraHub(original);
    const interrupted = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({
        ...camera,
        lastCaptureFailureAt: NOW.toISOString(),
      })),
    });
    expect(interrupted.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(interrupted.cameras[0]).toMatchObject({
      state: 'error',
      lastError: 'Recognition model unavailable',
      pill: beforeFailure.cameras[0]!.pill,
      nextAction: beforeFailure.cameras[0]!.nextAction,
    });
  });

  it('surfaces a current login refusal before an older inference error without local diagnostics', () => {
    const original = input({
      latestInferences: [
        {
          cameraId: 'camera-1',
          capturedAt: '2026-07-30T11:58:00.000Z',
          status: 'error',
          error: 'Recognition model unavailable',
        },
      ],
    });
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({
        ...camera,
        lastCaptureFailureAt: '2026-07-30T11:59:30Z',
        lastCaptureFailureReason: 'login_rejected',
      })),
    });
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Login needed', tone: 'is-warn', showsLastEvent: false },
      nextAction: { kind: 'link', label: 'Open camera setup', href: '/camera/connect' },
      pendingReviewCount: 2,
    });
    expect(hub.cameras[0]?.lastError).toContain('camera refused its saved login');
    // Cloud evidence survives a stale local snapshot and remains subordinate to plan denial.
    expect(withCameraMonitoringStatus(hub, [{ cameraId: 'camera-1', state: 'live' }])).toBe(hub);
    expect(withCameraMonitoringStatus(hub, [], true).cameras[0]?.pill.label).toBe(
      'Monitoring paused by plan',
    );
  });

  it('keeps a post-resume login refusal until a strictly newer decoded frame arrives', () => {
    const original = input({ latestInferences: [] });
    const failure = '2026-07-30T11:59:31.000Z';
    const modelFor = (lastSeenAt: string) =>
      buildCameraHub({
        ...original,
        agents: original.agents.map((agent) => ({ ...agent, version: '0.3.4' })),
        cameras: original.cameras.map((camera) => ({
          ...camera,
          monitoringResumedAt: '2026-07-30T11:59:30Z',
          lastCaptureFailureAt: failure,
          lastCaptureFailureReason: 'login_rejected',
          lastSeenAt,
        })),
      });
    for (const frame of ['2026-07-30T11:59:00Z', failure]) {
      expect(modelFor(frame).cameras[0]?.pill.label).toBe('Login needed');
      expect(modelFor(frame).coverage.watching).toBe(0);
    }
    const recovered = modelFor('2026-07-30T11:59:31.001Z');
    expect(recovered.coverage.watching).toBe(1);
    expect(recovered.cameras[0]).toMatchObject({
      state: 'connected',
      lastError: null,
      nextAction: null,
    });
  });

  it.each([undefined, null, 'unsupported_reason'])(
    'keeps generic guidance for an absent or unknown reason: %s',
    (lastCaptureFailureReason) => {
      const original = input();
      const hub = buildCameraHub({
        ...original,
        cameras: original.cameras.map((camera) => ({
          ...camera,
          lastCaptureFailureAt: NOW.toISOString(),
          lastCaptureFailureReason,
        })),
      });
      expect(hub.cameras[0]?.pill.label).toBe('Video interrupted');
      expect(hub.cameras[0]?.lastError).toContain('power and network');
    },
  );

  it.each([undefined, null, 'not a date', '2026-07-30T11:58:59.999Z'])(
    'keeps a static decoded stream healthy with legacy or recovered failure %s',
    (lastCaptureFailureAt) => {
      const original = input({ latestInferences: [] });
      const hub = buildCameraHub({
        ...original,
        cameras: original.cameras.map((camera) => ({ ...camera, lastCaptureFailureAt })),
      });
      expect(hub.coverage.watching).toBe(1);
      expect(hub.cameras[0]).toMatchObject({
        state: 'connected',
        pill: { label: 'Watching · no events yet' },
        lastError: null,
        nextAction: null,
      });
    },
  );

  it.each([
    { status: 'paused', roomId: 'room-1', state: 'paused', action: 'Resume monitoring' },
    { status: 'active', roomId: null, state: 'needs_setup', action: 'Finish setup' },
  ])('preserves $state before reported capture failure', ({ status, roomId, state, action }) => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({
        ...camera,
        status,
        roomId,
        lastCaptureFailureAt: NOW.toISOString(),
        lastCaptureFailureReason: 'login_rejected',
      })),
    });
    expect(hub.cameras[0]).toMatchObject({ state, nextAction: { label: action } });
    expect(hub.cameras[0]?.pill.label).not.toBe('Video interrupted');
    expect(hub.cameras[0]?.pill.label).not.toBe('Login needed');
  });

  it('keeps an offline owner as the recovery action despite a capture failure', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, lastHeartbeatAt: null })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        lastCaptureFailureAt: NOW.toISOString(),
        lastCaptureFailureReason: 'login_rejected',
      })),
    });
    expect(hub.coverage.watching).toBe(0);
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      nextAction: { kind: 'recheck', label: 'Check again' },
    });
    expect(hub.cameras[0]?.pill.label).not.toBe('Video interrupted');
    expect(hub.cameras[0]?.pill.label).not.toBe('Login needed');
  });

  it('hides a removed camera from coverage while keeping its name and review work available', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      cameras: [
        {
          ...original.cameras[0]!,
          roomId: null,
          status: 'paused',
          setupDismissed: true,
          removedRoomName: 'Supply room',
          lastCaptureFailureAt: NOW.toISOString(),
        },
      ],
    });
    expect(hub.cameras).toEqual([]);
    expect(hub.coverage).toEqual({ watching: 0, attention: 0, total: 0 });
    expect(hub.totalPendingReviews).toBe(2);
    expect(hub.dismissedCameras).toEqual([
      expect.objectContaining({
        id: 'camera-1',
        label: 'Supply room',
        room: null,
        pendingReviewCount: 2,
      }),
    ]);
  });
  it('numbers sibling cameras by creation time and keeps both assigned to the room', () => {
    const original = input();
    const camera = original.cameras[0]!;
    const hub = buildCameraHub({
      ...original,
      latestInferences: [],
      cameras: [
        { ...camera, id: 'a-newer', createdAt: '2026-07-02T00:00:00Z' },
        { ...camera, id: 'z-older', createdAt: '2026-07-01T00:00:00Z' },
      ],
    });
    expect(hub.cameras.map(({ id, label, room }) => ({ id, label, room }))).toEqual([
      { id: 'z-older', label: 'Supply room 1', room: { id: 'room-1', name: 'Supply room' } },
      { id: 'a-newer', label: 'Supply room 2', room: { id: 'room-1', name: 'Supply room' } },
    ]);
    expect(hub.coverage).toEqual({ watching: 2, attention: 0, total: 2 });
  });

  it('shows an online supported helper and a monitoring camera with room context', () => {
    const hub = buildCameraHub(input());
    expect(hub.helper).toMatchObject({ state: 'online', agentId: 'agent-1' });
    expect(hub.cameras[0]).toMatchObject({
      state: 'monitoring',
      room: { id: 'room-1', name: 'Supply room' },
      pendingReviewCount: 2,
      latestInferenceAt: '2026-07-30T11:58:00.000Z',
      nextAction: null,
    });
  });

  it('keeps quiet but recently seen cameras healthy when there is no review work', () => {
    const stale = buildCameraHub(
      input({
        pendingReviewCounts: {},
        latestInferences: [
          {
            cameraId: 'camera-1',
            capturedAt: '2026-07-30T11:30:00.000Z',
            status: 'applied',
            error: null,
          },
        ],
      }),
    );
    expect(stale.cameras[0]).toMatchObject({
      state: 'connected',
      latestInferenceAt: '2026-07-30T11:30:00.000Z',
    });

    const noEventsYet = buildCameraHub(input({ pendingReviewCounts: {}, latestInferences: [] }));
    expect(noEventsYet.cameras[0]?.state).toBe('connected');
  });

  it.each([
    ['0.1.1', 'update_required'],
    ['not-a-version', 'update_required'],
    [null, 'update_required'],
  ] as const)('fails closed for helper version %s', (version, expected) => {
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'paired',
            version,
            lastHeartbeatAt: '2026-07-30T11:59:00.000Z',
          },
        ],
      }),
    );
    expect(hub.helper.state).toBe(expected);
    expect(hub.cameras[0]?.state).toBe('error');
    expect(hub.cameras[0]?.nextAction).toMatchObject({ href: '/desktop' });
  });

  it('does not call a stale heartbeat healthy', () => {
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'paired',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:40:00.000Z',
          },
        ],
      }),
    );
    expect(hub.helper.state).toBe('offline');
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      nextAction: { kind: 'recheck', label: 'Check again' },
    });
  });

  it('uses the camera-owned helper state when an organization has multiple sites', () => {
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-online',
            status: 'online',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'agent-offline',
            status: 'offline',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:40:00.000Z',
          },
        ],
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-offline',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
        ],
      }),
    );

    expect(hub.helper).toMatchObject({ state: 'online', agentId: 'agent-online' });
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      nextAction: { kind: 'recheck', label: 'Check again' },
    });
  });

  it('uses each operational camera state exactly once with one next action when needed', () => {
    const hub = buildCameraHub(
      input({
        cameras: [
          {
            id: 'monitoring',
            roomId: 'room-monitoring',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'connected',
            roomId: 'room-connected',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'paused',
            roomId: 'room-paused',
            status: 'paused',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'setup',
            roomId: null,
            status: 'discovered',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: null,
            lastReportedAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'error',
            roomId: 'room-error',
            status: 'offline',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:30:00.000Z',
          },
        ],
        rooms: [
          { id: 'room-monitoring', name: 'Room M' },
          { id: 'room-connected', name: 'Room C' },
          { id: 'room-paused', name: 'Room P' },
          { id: 'room-error', name: 'Room E' },
        ],
        latestInferences: [
          {
            cameraId: 'monitoring',
            capturedAt: '2026-07-30T11:58:00.000Z',
            status: 'applied',
            error: null,
          },
        ],
        pendingReviewCounts: {},
      }),
    );
    expect(hub.cameras.map((camera) => camera.state)).toEqual([
      'error',
      'needs_setup',
      'paused',
      'connected',
      'monitoring',
    ]);
    expect(hub.cameras.find((camera) => camera.id === 'paused')?.nextAction).toMatchObject({
      kind: 'resume',
    });
    expect(hub.cameras.find((camera) => camera.id === 'setup')?.nextAction).toMatchObject({
      href: '/camera/connect',
    });
    expect(hub.cameras.find((camera) => camera.id === 'error')?.nextAction).toBeTruthy();
    expect(hub.cameras.find((camera) => camera.id === 'connected')?.nextAction).toBeNull();
  });

  it('treats a missing or reserved room as setup required', () => {
    for (const rooms of [[], [{ id: 'room-1', name: 'Unassigned' }]]) {
      const camera = buildCameraHub(input({ rooms })).cameras[0];
      expect(camera).toMatchObject({
        state: 'needs_setup',
        nextAction: { label: 'Finish setup', href: '/camera/connect' },
      });
    }
  });

  it('keeps a dismissed discovered camera recoverable but out of attention and coverage', () => {
    const dismissedCamera = {
      id: 'camera-1',
      roomId: 'room-1',
      status: 'discovered',
      connectionType: 'rtsp',
      agentRef: 'agent-1',
      lastSeenAt: null,
      lastReportedAt: '2026-07-30T11:59:00.000Z',
      setupDismissed: true,
    } as CameraHubInput['cameras'][number];

    const hub = buildCameraHub(
      input({
        cameras: [dismissedCamera],
        rooms: [],
        latestInferences: [],
        pendingReviewCounts: {},
      }),
    );

    expect(hub.cameras).toHaveLength(0);
    expect(hub.dismissedCameras).toHaveLength(1);
    expect(hub.dismissedCameras?.[0]).toMatchObject({
      id: 'camera-1',
      dismissible: false,
    });
    expect(hub.coverage).toEqual({ watching: 0, attention: 0, total: 0 });
  });

  it('keeps the latest actionable error and review count on the camera', () => {
    const camera = buildCameraHub(
      input({
        latestInferences: [
          {
            cameraId: 'camera-1',
            capturedAt: '2026-07-30T11:58:00.000Z',
            status: 'failed',
            error: 'Camera view is blocked',
          },
        ],
        pendingReviewCounts: { 'camera-1': 4 },
      }),
    ).cameras[0];
    expect(camera).toMatchObject({
      state: 'error',
      lastError: 'Camera view is blocked',
      pendingReviewCount: 4,
      nextAction: { label: 'Check camera', href: '/camera/connect' },
    });
  });

  // Browser capture was retired. Legacy webcam and phone rows still render, but
  // nothing can make one watch again: no row may link to the deleted capture page,
  // and none may offer setup work (a room, a resume) that cannot bring it back.
  it.each([
    {
      connectionType: 'webcam',
      status: 'active',
      roomId: 'room-1',
      seen: '2026-07-30T11:30:00.000Z',
    },
    { connectionType: 'phone', status: 'active', roomId: 'room-1', seen: null },
    { connectionType: 'webcam', status: 'paused', roomId: 'room-1', seen: null },
    { connectionType: 'webcam', status: 'active', roomId: null, seen: null },
    { connectionType: 'phone', status: 'discovered', roomId: 'room-1', seen: null },
    { connectionType: 'webcam', status: 'discovered', roomId: null, seen: null },
  ])(
    'reports a legacy $connectionType camera ($status, room $roomId) as retired, with removal as the next step',
    ({ connectionType, status, roomId, seen }) => {
      const hub = buildCameraHub(
        input({
          agents: [],
          cameras: [
            {
              id: 'browser-1',
              roomId,
              status,
              connectionType,
              agentRef: null,
              lastSeenAt: seen,
            },
          ],
          rooms: [{ id: 'room-1', name: 'Supply room' }],
          latestInferences: [
            {
              cameraId: 'browser-1',
              capturedAt: '2026-07-30T11:58:00.000Z',
              status: 'needs_review',
              error: null,
            },
          ],
          pendingReviewCounts: { 'browser-1': 2 },
        }),
      );
      const camera = hub.cameras[0];

      expect(camera).toMatchObject({
        state: 'error',
        pill: { label: 'Retired', tone: 'is-warn', showsLastEvent: false },
        nextAction: null,
        rediscoverable: false,
        // Its photos and queued changes stay reachable for review.
        pendingReviewCount: 2,
      });
      expect(camera?.lastError).toMatch(/no longer supported/i);
      // The phone and staff read this too: retired rows hold no slot, and
      // the note names who may remove one and where.
      expect(camera?.lastError).toMatch(/does not count toward your plan/i);
      expect(camera?.lastError).toMatch(/owner or manager can remove it from Cameras on the web/i);
      expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
      expect(JSON.stringify(hub)).not.toMatch(/\/webcam|\/camera\/add/);
    },
  );

  it('leaves retired browser cameras out of the configured count the runtime line reads', () => {
    const hub = buildCameraHub(
      input({
        cameras: [
          {
            id: 'browser-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'webcam',
            agentRef: null,
            lastSeenAt: null,
          },
        ],
        latestInferences: [],
        pendingReviewCounts: {},
      }),
    );

    expect(hub.cameras[0]?.state).toBe('error');
    // "No cameras connected — add one", never "1 camera is configured, but none
    // are actively watching" for a camera the runtime never owned.
    expect(countConfiguredCameras(hub.cameras)).toBe(0);
  });

  it('keeps a browser camera that reported a frame in the last few minutes watching', () => {
    // Nothing refreshes a browser camera's last-seen time any more, so this window
    // closes for every real one within CAMERA_STALE_WINDOW_MS of the retirement. The
    // QA fixture (tests/e2e/helpers/qa-org.ts) writes it directly to stand in for a
    // watching camera, and the Argus specs read that pill.
    const camera = buildCameraHub(
      input({
        agents: [],
        cameras: [
          {
            id: 'browser-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'webcam',
            agentRef: null,
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
        ],
        latestInferences: [],
        pendingReviewCounts: {},
      }),
    ).cameras[0];

    expect(camera).toMatchObject({
      state: 'connected',
      pill: { label: 'Watching · no events yet' },
      lastError: null,
      nextAction: null,
    });
  });
});

describe('coverage', () => {
  it('counts what is actually watching versus what needs a person', () => {
    const hub = buildCameraHub(
      input({
        cameras: [
          {
            id: 'c1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'c2',
            roomId: 'room-2',
            status: 'discovered',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
            lastReportedAt: '2026-07-30T11:59:00.000Z',
          },
          {
            id: 'c3',
            roomId: 'room-3',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: null,
            lastSeenAt: null,
          },
        ],
        rooms: [
          { id: 'room-1', name: 'Supply room' },
          { id: 'room-2', name: 'Pantry' },
          { id: 'room-3', name: 'Store' },
        ],
        latestInferences: [
          {
            cameraId: 'c1',
            capturedAt: '2026-07-30T11:58:00.000Z',
            status: 'applied',
            error: null,
          },
        ],
        pendingReviewCounts: {},
      }),
    );
    expect(hub.coverage).toEqual({ watching: 1, attention: 2, total: 3 });
  });

  it('reports nothing rather than zero-of-zero for a location with no cameras', () => {
    expect(buildCameraHub(input({ cameras: [], rooms: [] })).coverage).toEqual({
      watching: 0,
      attention: 0,
      total: 0,
    });
  });

  it('counts a paused camera as needing a person, not as watching', () => {
    const hub = buildCameraHub(
      input({
        cameras: [
          {
            id: 'c1',
            roomId: 'room-1',
            status: 'paused',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
        ],
        rooms: [{ id: 'room-1', name: 'Supply room' }],
        latestInferences: [],
        pendingReviewCounts: {},
      }),
    );
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
  });
});

describe('unreported discoveries', () => {
  // The camera runtime re-reports every device it still sees about every 80 s.
  // A discovered row nobody has reported for 15 minutes is a device that left
  // the network (or a runtime that did); listing it is how dismissed and
  // duplicate cameras kept coming back as "Unassigned camera" (PM-545).
  function discovery(
    camera: Partial<CameraHubInput['cameras'][number]>,
  ): CameraHubInput['cameras'][number] {
    return {
      id: 'found',
      roomId: null,
      status: 'discovered',
      connectionType: 'rtsp',
      agentRef: 'agent-1',
      lastSeenAt: null,
      ...camera,
    };
  }

  function minutesAgo(minutes: number): string {
    return new Date(NOW.getTime() - minutes * 60_000).toISOString();
  }

  function hubWith(cameras: CameraHubInput['cameras']) {
    return buildCameraHub(
      input({ cameras, rooms: [], latestInferences: [], pendingReviewCounts: {} }),
    );
  }

  it('lists a discovery reported within the last fifteen minutes', () => {
    for (const minutes of [14, 15]) {
      const hub = hubWith([discovery({ lastReportedAt: minutesAgo(minutes) })]);
      expect(hub.cameras).toEqual([expect.objectContaining({ id: 'found', state: 'needs_setup' })]);
    }
  });

  it('drops a discovery nobody has reported for longer, from every list and count', () => {
    const hub = hubWith([
      discovery({ id: 'fresh', lastReportedAt: minutesAgo(14) }),
      discovery({ id: 'ghost', lastReportedAt: minutesAgo(16) }),
    ]);
    expect(hub.cameras.map((camera) => camera.id)).toEqual(['fresh']);
    expect(hub.dismissedCameras).toEqual([]);
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(hub.helpers[0]?.ownedCameraCount).toBe(1);
  });

  it('judges a row with no report stamp by when it was created', () => {
    expect(hubWith([discovery({ createdAt: minutesAgo(5) })]).cameras).toHaveLength(1);
    expect(hubWith([discovery({ createdAt: minutesAgo(2 * 24 * 60) })]).cameras).toHaveLength(0);
    expect(hubWith([discovery({})]).cameras).toHaveLength(0);
  });

  it('leaves a dismissed discovery off the restore list once it stops being reported', () => {
    const hub = hubWith([discovery({ setupDismissed: true, lastReportedAt: minutesAgo(16) })]);
    expect(hub.cameras).toEqual([]);
    expect(hub.dismissedCameras).toEqual([]);
  });

  it('keeps a deliberately restored saved camera visible without claiming fresh video', () => {
    const hub = buildCameraHub(
      input({
        cameras: [
          discovery({
            id: 'camera-1',
            lastReportedAt: minutesAgo(120),
            removedRoomName: 'Supply room',
          }),
          discovery({ id: 'stale-discovery', lastReportedAt: minutesAgo(120) }),
        ],
      }),
    );
    expect(hub.cameras).toEqual([
      expect.objectContaining({
        id: 'camera-1',
        state: 'needs_setup',
        room: null,
        pendingReviewCount: 2,
      }),
    ]);
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(hub.assignableRooms).toEqual([{ id: 'room-1', name: 'Supply room' }]);
    expect(hub.totalPendingReviews).toBe(2);
  });

  it('never hides a webcam, which no discovery report ever covers', () => {
    // restore_camera puts a removed webcam back to `discovered`; it must stay listed.
    const hub = hubWith([
      discovery({ connectionType: 'webcam', agentRef: null, createdAt: minutesAgo(2 * 24 * 60) }),
    ]);
    expect(hub.cameras).toHaveLength(1);
  });

  it('never hides a camera past setup, however old its last report', () => {
    const hub = hubWith([
      discovery({
        status: 'active',
        lastSeenAt: minutesAgo(1),
        lastReportedAt: minutesAgo(2 * 24 * 60),
      }),
    ]);
    expect(hub.cameras).toHaveLength(1);
  });
});

describe('offline helper actions', () => {
  const offlineAgents: CameraHubInput['agents'] = [
    { id: 'agent-1', status: 'paired', version: '0.1.2', lastHeartbeatAt: '2026-07-30T11:40:00Z' },
  ];

  it('never offers a link that cannot reconnect an already-paired helper', () => {
    const hub = buildCameraHub(input({ agents: offlineAgents }));
    expect(hub.helper.state).toBe('offline');
    expect(hub.helper.nextAction).toEqual({ kind: 'recheck', label: 'Check again' });
    // /camera/connect can only claim an UNPAIRED agent, so sending an offline paired
    // helper there is a dead end. Guard against it coming back.
    expect(hub.helper.nextAction?.href).toBeUndefined();
  });

  it('routes a new camera-runtime installation to ProcureMate Desktop', () => {
    const hub = buildCameraHub(input({ agents: [] }));
    expect(hub.helper.state).toBe('not_installed');
    expect(hub.helper.nextAction).toEqual({
      kind: 'link',
      label: 'Get ProcureMate Desktop',
      href: '/desktop',
    });
    expect(hub.cameras[0]?.nextAction).toEqual({
      kind: 'link',
      label: 'Get ProcureMate Desktop',
      href: '/desktop',
    });
  });
});

describe('revoked helpers', () => {
  const FRESH_HEARTBEAT = '2026-07-30T11:59:00.000Z';

  it('reports a revoked helper as revoked even with a fresh heartbeat', () => {
    // Order matters: revocation is checked BEFORE liveness. A helper revoked
    // seconds ago still has a heartbeat inside the online window, and calling it
    // "online" would contradict the very action the admin just took.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper.state).toBe('revoked');
    expect(hub.helper.lastHeartbeatAt).toBe(FRESH_HEARTBEAT);
  });

  it('updates an unsupported revoked helper before sending it to pairing', () => {
    // Both pair endpoints reject an unsupported version with `update_required`,
    // so pairing first would be a dead end. The installer preserves local camera
    // configuration and the updated helper can then rotate back into pairing.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'revoked',
            version: '0.0.1',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper.state).toBe('revoked');
    expect(hub.helper.nextAction).toEqual({
      kind: 'link',
      label: 'Update ProcureMate Desktop first',
      href: '/desktop',
    });
  });

  it('updates before pairing a camera whose revoked helper is unsupported', () => {
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'revoked',
            version: '0.0.1',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
    });
  });

  it('lets the live helper represent the site while a revoked one still exists', () => {
    // A revoked row lingers after re-pairing. It must never become the headline
    // while something is actually watching, or the hub reports an outage that
    // is not happening.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-revoked',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
          {
            id: 'agent-live',
            status: 'paired',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:58:30.000Z',
          },
        ],
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-live',
            lastSeenAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper).toMatchObject({ state: 'online', agentId: 'agent-live', nextAction: null });
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('opens camera setup while a camera is still attached to a revoked identity', () => {
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-revoked',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
          {
            id: 'agent-live',
            status: 'paired',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:58:30.000Z',
          },
        ],
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-revoked',
            lastSeenAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper).toMatchObject({ state: 'online', agentId: 'agent-live' });
    expect(hub.cameras[0]?.nextAction).toEqual({
      kind: 'link',
      label: 'Open camera setup',
      href: '/camera/connect',
    });
  });

  it('does not let a revoked helper with the newest heartbeat win the tie-break', () => {
    // The revoked row is the most recent beater here; the sort must run over
    // the LIVE agents only, otherwise re-pairing looks like it never happened.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-revoked',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:59:59.000Z',
          },
          {
            id: 'agent-live',
            status: 'paired',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:40:00.000Z',
          },
        ],
      }),
    );

    expect(hub.helper).toMatchObject({ state: 'offline', agentId: 'agent-live' });
    expect(hub.helper.nextAction).toEqual({ kind: 'recheck', label: 'Check again' });
  });

  it('falls back to revoked, pointing at pairing, when every helper is revoked', () => {
    // A revoked helper cannot come back on its own, so "Check again" would be a
    // button that can never succeed. Pairing again is the only honest action.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-old',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T10:00:00.000Z',
          },
          {
            id: 'agent-new',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper.state).toBe('revoked');
    // The most recently seen revoked helper is the one the operator remembers.
    expect(hub.helper.agentId).toBe('agent-new');
    expect(hub.helper.nextAction).toEqual({
      kind: 'link',
      label: 'Reconnect camera runtime',
      href: '/camera/connect',
    });
  });

  it('lets the Helper card alone carry recovery while the whole site is revoked', () => {
    // The Helper card is already the headline in this state, with the correct
    // action. A per-row copy of it — or worse, a different instruction — turned
    // one outage into several contradictory buttons, so the row defers.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-1',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper.nextAction).toEqual({
      kind: 'link',
      label: 'Reconnect camera runtime',
      href: '/camera/connect',
    });
    expect(hub.cameras[0]).toMatchObject({ state: 'error', nextAction: null });
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
  });

  it('never contradicts an "Update ProcureMate Desktop first" card with a row saying to reconnect', () => {
    // Split-brain regression: the newest revoked helper is unsupported, so the
    // central card says "Update ProcureMate Desktop first" (/desktop) — while the
    // camera's own revoked helper is supported, which used to make its row say
    // "Pair a helper" (/camera/connect) at the same time. The row defers.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-supported',
            status: 'revoked',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T10:00:00.000Z',
          },
          {
            id: 'agent-outdated',
            status: 'revoked',
            version: '0.0.1',
            lastHeartbeatAt: FRESH_HEARTBEAT,
          },
        ],
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-supported',
            lastSeenAt: FRESH_HEARTBEAT,
          },
        ],
      }),
    );

    expect(hub.helper.state).toBe('revoked');
    expect(hub.helper.nextAction).toEqual({
      kind: 'link',
      label: 'Update ProcureMate Desktop first',
      href: '/desktop',
    });
    expect(hub.cameras[0]).toMatchObject({ state: 'error', nextAction: null });
  });
});

describe('paired helper roster', () => {
  // `helper` (the headline) picks "the" helper by newest heartbeat. With two
  // online at once that choice flips between page loads (#612), so anything
  // that must name one specific machine — the version on the card, the
  // Disconnect button — reads from this roster instead.
  const FRESH = '2026-07-30T11:59:30.000Z';
  const OLDER = '2026-07-30T11:59:00.000Z';
  const twoOnline: CameraHubInput['agents'] = [
    { id: 'agent-old', status: 'paired', version: '0.1.16', lastHeartbeatAt: OLDER },
    { id: 'agent-new', status: 'paired', version: '0.1.29', lastHeartbeatAt: FRESH },
  ];

  it('lists every paired helper newest first, with the cameras each one owns', () => {
    const hub = buildCameraHub(
      input({
        agents: twoOnline,
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-new',
            lastSeenAt: FRESH,
          },
          {
            id: 'camera-2',
            roomId: 'room-2',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-new',
            lastSeenAt: FRESH,
          },
        ],
        rooms: [
          { id: 'room-1', name: 'Supply room' },
          { id: 'room-2', name: 'Pantry' },
        ],
      }),
    );

    expect(hub.helpers).toEqual([
      {
        agentId: 'agent-new',
        version: '0.1.29',
        lastHeartbeatAt: FRESH,
        state: 'online',
        ownedCameraCount: 2,
      },
      {
        agentId: 'agent-old',
        version: '0.1.16',
        lastHeartbeatAt: OLDER,
        state: 'online',
        ownedCameraCount: 0,
      },
    ]);
    expect(hub.multipleHelpersOnline).toBe(true);
  });

  it('keeps a single paired helper as one explicit row and raises no warning', () => {
    const hub = buildCameraHub(input());

    expect(hub.helpers).toEqual([
      {
        agentId: 'agent-1',
        version: '0.1.2',
        lastHeartbeatAt: '2026-07-30T11:59:00.000Z',
        state: 'online',
        ownedCameraCount: 1,
      },
    ]);
    expect(hub.multipleHelpersOnline).toBe(false);
  });

  it('leaves revoked helpers off the roster', () => {
    const hub = buildCameraHub(
      input({
        agents: [
          { id: 'agent-revoked', status: 'revoked', version: '0.1.29', lastHeartbeatAt: FRESH },
          { id: 'agent-live', status: 'paired', version: '0.1.2', lastHeartbeatAt: OLDER },
        ],
      }),
    );

    expect(hub.helpers.map((row) => row.agentId)).toEqual(['agent-live']);
    expect(hub.multipleHelpersOnline).toBe(false);
    expect(
      buildCameraHub(
        input({
          agents: [{ id: 'agent-1', status: 'revoked', version: '0.1.2', lastHeartbeatAt: FRESH }],
        }),
      ).helpers,
    ).toEqual([]);
    expect(buildCameraHub(input({ agents: [] })).helpers).toEqual([]);
  });

  it('counts only helpers that are actually online toward the two-online warning', () => {
    // Each row carries the same state a camera row would derive for its owner,
    // so an outdated or silent helper is listed — with its own Disconnect — but
    // never mistaken for a second live one.
    const hub = buildCameraHub(
      input({
        agents: [
          {
            id: 'agent-stale',
            status: 'paired',
            version: '0.1.2',
            lastHeartbeatAt: '2026-07-30T11:40:00.000Z',
          },
          { id: 'agent-online', status: 'paired', version: '0.1.2', lastHeartbeatAt: FRESH },
          { id: 'agent-outdated', status: 'paired', version: '0.1.1', lastHeartbeatAt: OLDER },
        ],
      }),
    );

    expect(hub.helpers.map((row) => [row.agentId, row.state])).toEqual([
      ['agent-online', 'online'],
      ['agent-outdated', 'update_required'],
      ['agent-stale', 'offline'],
    ]);
    expect(hub.multipleHelpersOnline).toBe(false);
  });
});

describe('hosted inference switch', () => {
  it('flags a deployment that cannot accept vision results at all', () => {
    // A paired, heartbeating helper whose every delivery is 503'd looks perfectly
    // healthy from here: the screen said "watching" while nothing could be
    // recorded. Operators are entitled to know why counts stopped moving.
    const hub = buildCameraHub(input({ hostedInferenceEnabled: false }));

    expect(hub.inferenceDisabled).toBe(true);
    // It is a server switch, not a camera fault — the camera itself stays healthy
    // so nobody is sent hunting a break that isn't there.
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('stays quiet about the switch when there is no camera to be affected', () => {
    const hub = buildCameraHub(
      input({ hostedInferenceEnabled: false, cameras: [], rooms: [], latestInferences: [] }),
    );

    expect(hub.inferenceDisabled).toBe(false);
  });

  it('does not flag an enabled deployment', () => {
    expect(buildCameraHub(input({ hostedInferenceEnabled: true })).inferenceDisabled).toBe(false);
  });
});

describe('AI credit', () => {
  it('keeps the camera watching and says it can’t name products (WS2-D3)', () => {
    // Every clip is refused before reading, but each reach still becomes a
    // question in Review, so to the shelf the camera is still watching.
    const hub = buildCameraHub(input({ aiCreditExhausted: true }));

    expect(hub.cameras[0]).toMatchObject({
      state: 'monitoring',
      condition: 'ai_credit',
      pill: {
        label: 'Can’t name products · AI credit used up',
        tone: 'is-warn',
        showsLastEvent: false,
      },
      nextAction: { kind: 'link', label: 'Add AI credit', href: '/settings/ai-usage' },
      pendingReviewCount: 2,
    });
    expect(hub.cameras[0]?.lastError).toContain('AI credit is used up');
    // The camera still records: each movement waits in Review for a name.
    expect(hub.cameras[0]?.lastError).toContain('waits in Review');
    expect(hub.coverage).toEqual({ watching: 1, attention: 0, total: 1 });
    expect(hub.aiCreditExhausted).toBe(true);
  });

  it('leaves credit to the hub-wide note while clip reading is off', () => {
    const hub = buildCameraHub(input({ aiCreditExhausted: true, hostedInferenceEnabled: false }));

    expect(hub.cameras[0]).toMatchObject({
      state: 'monitoring',
      condition: 'clip_reading_off',
      nextAction: null,
      lastError: null,
    });
    expect(hub.cameras[0]?.pill.label).toContain('Watching');
    expect(hub.aiCreditExhausted).toBe(false);
    expect(hub.inferenceDisabled).toBe(true);
  });

  it('never blames credit on a browser camera, which reads no clips', () => {
    const original = input({ aiCreditExhausted: true });
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({
        ...camera,
        connectionType: 'webcam',
        agentRef: null,
      })),
    });
    expect(hub.cameras[0]?.condition).not.toBe('ai_credit');
    expect(hub.aiCreditExhausted).toBe(false);
  });

  it('lets interrupted local video replace the credit row, without the credit link', () => {
    const hub = withCameraMonitoringStatus(buildCameraHub(input({ aiCreditExhausted: true })), [
      { cameraId: 'camera-1', state: 'stalled' },
    ]);

    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      condition: 'camera_video',
      pill: { label: 'Video interrupted' },
      nextAction: null,
    });
    expect(hub.aiCreditExhausted).toBe(false);
    expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
  });

  it('sends a refused camera login to camera setup, not to credit', () => {
    const hub = withCameraMonitoringStatus(buildCameraHub(input({ aiCreditExhausted: true })), [
      { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
    ]);
    expect(hub.cameras[0]).toMatchObject({
      pill: { label: 'Login needed' },
      nextAction: { kind: 'link', label: 'Open camera setup', href: '/camera/connect' },
    });
  });

  it('leaves a camera that is not watching with its own explanation', () => {
    const original = input({ aiCreditExhausted: true });
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({ ...camera, status: 'paused' })),
    });

    expect(hub.cameras[0]?.state).toBe('paused');
    expect(hub.cameras[0]?.pill.label).toBe('Paused');
    // Nothing was paused for credit, so no summary names it.
    expect(hub.aiCreditExhausted).toBe(false);
  });

  it('keeps a camera watching while credit remains', () => {
    expect(buildCameraHub(input({ aiCreditExhausted: false })).cameras[0]?.state).toBe(
      'monitoring',
    );
    expect(buildCameraHub(input()).cameras[0]?.state).toBe('monitoring');
  });

  it('lets the camera allowance refusal speak first when both apply', () => {
    const hub = withCameraMonitoringStatus(
      buildCameraHub(input({ aiCreditExhausted: true })),
      [],
      true,
    );

    expect(hub.cameras[0]?.pill.label).toBe('Monitoring paused by plan');
    // The rows now say plan, so no summary may still say "Add AI credit".
    expect(hub.aiCreditExhausted).toBe(false);
  });
});

describe('Helper recognition health', () => {
  const FAULT =
    'Cloud recognition is unavailable: the bundled palm detector could not be loaded. Restart Desktop or contact ProcureMate if this continues.';
  function reporting(
    recognition: { ready: boolean | null; fault: string | null; reportedAt: string },
    version = '0.3.18',
  ) {
    const original = input();
    return {
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, version, recognition })),
    };
  }

  it('stops calling a camera watching when its Helper says it cannot read', () => {
    const hub = buildCameraHub(
      reporting({ ready: false, fault: FAULT, reportedAt: '2026-07-30T11:59:00.000Z' }),
    );

    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      condition: 'not_reading',
      pill: { label: 'Video only · not reading', tone: 'is-warn', showsLastEvent: false },
      lastError: FAULT,
      // Its own sentence says what to do on that computer; camera setup can't fix it.
      nextAction: { kind: 'recheck', label: 'Check again' },
      pendingReviewCount: 2,
    });
    expect(hub.coverage.watching).toBe(0);
  });

  it('keeps watching a Helper that is only starting up and has nothing to explain', () => {
    // From 0.3.18 every lasting pause carries the Desktop window's sentence.
    const hub = buildCameraHub(
      reporting({ ready: false, fault: null, reportedAt: '2026-07-30T11:59:00.000Z' }),
    );
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('names an older Helper that cannot say why it is not reading, and the way out', () => {
    const hub = buildCameraHub(
      reporting({ ready: false, fault: null, reportedAt: '2026-07-30T11:59:00.000Z' }, '0.3.17'),
    );

    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Video only · not reading' },
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
    });
    expect(hub.cameras[0]?.lastError).toContain('not reading what moves on the shelf');
    expect(hub.coverage.watching).toBe(0);
  });

  it('keeps watching a Helper too old to say whether it is reading', () => {
    const hub = buildCameraHub(
      reporting({ ready: null, fault: null, reportedAt: '2026-07-30T11:59:00.000Z' }, '0.1.2'),
    );
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('trusts no fault-less report from an older Helper past the online window', () => {
    const hub = buildCameraHub(
      reporting({ ready: false, fault: null, reportedAt: '2026-07-30T11:50:00.000Z' }, '0.3.17'),
    );
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('trusts no health report older than the Helper online window', () => {
    const hub = buildCameraHub(
      reporting({ ready: false, fault: FAULT, reportedAt: '2026-07-30T11:50:00.000Z' }),
    );
    expect(hub.cameras[0]?.state).toBe('monitoring');
  });

  it('leaves an unconfigured deployment to its own note, as before', () => {
    const hub = buildCameraHub({
      ...reporting({ ready: false, fault: FAULT, reportedAt: '2026-07-30T11:59:00.000Z' }),
      hostedInferenceEnabled: false,
    });
    expect(hub.cameras[0]?.state).toBe('monitoring');
    expect(hub.inferenceDisabled).toBe(true);
  });

  it('lets local video replace a not-reading row, as camera_video outranks not_reading', () => {
    const cloud = buildCameraHub(
      reporting({ ready: false, fault: FAULT, reportedAt: '2026-07-30T11:59:00.000Z' }),
    );
    expect(cloud.cameras[0]?.condition).toBe('not_reading');

    const login = withCameraMonitoringStatus(cloud, [
      { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
    ]);
    expect(login.cameras[0]).toMatchObject({
      state: 'error',
      condition: 'camera_video',
      pill: { label: 'Login needed' },
      nextAction: { kind: 'link', label: 'Open camera setup', href: '/camera/connect' },
    });
    expect(login.cameras[0]?.lastError).toContain('refused its saved login');

    const stalled = withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: 'stalled' }]);
    // Check again would answer about reading, not about the lost picture.
    expect(stalled.cameras[0]).toMatchObject({
      condition: 'camera_video',
      pill: { label: 'Video interrupted' },
      nextAction: null,
    });

    // Live local video is no fault: the row keeps saying it is not reading.
    expect(
      withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: 'live' }]).cameras[0],
    ).toEqual(cloud.cameras[0]);
  });

  it('says it is not reading even when AI credit is also used up', () => {
    // Adding credit would not make this Desktop read, so not reading speaks first.
    const hub = buildCameraHub({
      ...reporting({ ready: false, fault: FAULT, reportedAt: '2026-07-30T11:59:00.000Z' }),
      aiCreditExhausted: true,
    });
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      condition: 'not_reading',
      pill: { label: 'Video only · not reading' },
      lastError: FAULT,
      nextAction: { kind: 'recheck', label: 'Check again' },
    });
    expect(hub.aiCreditExhausted).toBe(false);
  });
});

describe('camera condition precedence', () => {
  it('is one table, highest first', () => {
    expect(CAMERA_CONDITION_PRECEDENCE).toEqual([
      'retired',
      'clip_consent',
      'plan_blocked',
      'camera_video',
      'runtime_stopped',
      'clip_reading_off',
      'not_reading',
      'shares_a_room',
      'ai_credit',
      'camera_position',
    ]);
  });

  it('picks the highest condition that applies, or none', () => {
    expect(strongestCameraCondition({ ai_credit: true, not_reading: true })).toBe('not_reading');
    expect(strongestCameraCondition({ ai_credit: true, clip_reading_off: true })).toBe(
      'clip_reading_off',
    );
    expect(strongestCameraCondition({ camera_video: true, clip_reading_off: true })).toBe(
      'camera_video',
    );
    expect(strongestCameraCondition({ retired: false, ai_credit: false })).toBeNull();
    expect(strongestCameraCondition({})).toBeNull();
  });

  it('lets the plan block outrank a credit row, as the table says', () => {
    const hub = withCameraMonitoringStatus(
      buildCameraHub(input({ aiCreditExhausted: true })),
      [],
      true,
    );
    expect(hub.cameras[0]).toMatchObject({
      condition: 'plan_blocked',
      pill: { label: 'Monitoring paused by plan' },
    });
  });

  it('leaves a healthy watching row without a condition', () => {
    expect(buildCameraHub(input()).cameras[0]?.condition).toBeNull();
  });
});

describe('check camera position (WS11-T8)', () => {
  const moved = {
    cameraId: 'camera-1',
    monitoredSeconds: 3_600,
    windowsInsidePalm: 4,
    windowsRejected: 0,
    reachesSent: 2,
    sceneChecksMoved: 3,
    sceneChecksSteady: 1,
  };

  it.each([
    ['monitoring', input()],
    ['connected', input({ latestInferences: [] })],
  ])('warns a %s camera without changing its state or coverage', (state, original) => {
    const hub = buildCameraHub({ ...original, placementSummaries: [moved] });
    expect(hub.cameras[0]).toMatchObject({
      state,
      condition: 'camera_position',
      placement: 'view_moved',
      pill: { label: 'Check camera position', tone: 'is-warn', showsLastEvent: false },
      nextAction: {
        kind: 'link',
        label: 'Edit watched area',
        href: '/camera/connect?edit_camera=camera-1',
      },
    });
    expect(hub.cameras[0]?.lastError).toContain('Camera settings → Manage → Edit watched area');
    expect(hub.coverage).toEqual({ watching: 1, attention: 0, total: 1 });
  });

  it('says nothing for a paused camera, analysis switched off, or used-up credit', () => {
    const original = input();
    const paused = buildCameraHub({
      ...original,
      placementSummaries: [moved],
      cameras: original.cameras.map((camera) => ({ ...camera, status: 'paused' })),
    });
    expect(paused.cameras[0]?.placement).toBeNull();
    expect(
      buildCameraHub({ ...original, placementSummaries: [moved], hostedInferenceEnabled: false })
        .cameras[0]?.placement,
    ).toBeNull();
    // Credit ranks higher, so the row names credit; placement waits for it.
    expect(
      buildCameraHub({ ...original, placementSummaries: [moved], aiCreditExhausted: true })
        .cameras[0]?.condition,
    ).toBe('ai_credit');
  });

  it('clears the warning when local video or the plan takes over the row', () => {
    const cloud = buildCameraHub({ ...input(), placementSummaries: [moved] });
    const stalled = withCameraMonitoringStatus(cloud, [{ cameraId: 'camera-1', state: 'stalled' }]);
    expect(stalled.cameras[0]).toMatchObject({
      pill: { label: 'Video interrupted' },
      placement: null,
      nextAction: null,
    });
    const blocked = withCameraMonitoringStatus(cloud, [], true);
    expect(blocked.cameras[0]).toMatchObject({
      pill: { label: 'Monitoring paused by plan' },
      placement: null,
    });
  });

  it('reads no counters as no warning', () => {
    expect(buildCameraHub(input()).cameras[0]?.placement).toBeNull();
  });

  // Only a watching camera can be moved into a better view; every other row
  // already says what stands in the way, and the counters must not override it.
  it.each([
    [
      'an errored camera',
      input({
        latestInferences: [
          {
            cameraId: 'camera-1',
            capturedAt: '2026-07-30T11:58:00.000Z',
            status: 'failed',
            error: 'Camera view is blocked',
          },
        ],
      }),
    ],
    [
      'a camera still waiting for setup',
      input({
        cameras: input().cameras.map((camera) => ({ ...camera, agentRef: null })),
      }),
    ],
    [
      'a camera with no room',
      input({ cameras: input().cameras.map((camera) => ({ ...camera, roomId: null })) }),
    ],
    [
      'a retired browser camera',
      input({
        agents: [],
        cameras: input().cameras.map((camera) => ({
          ...camera,
          connectionType: 'webcam',
          agentRef: null,
        })),
      }),
    ],
  ])('says nothing about position for %s', (_case, original) => {
    const camera = buildCameraHub({ ...original, placementSummaries: [moved] }).cameras[0];
    expect(camera).toBeDefined();
    expect(camera?.placement).toBeNull();
    expect(camera?.condition).not.toBe('camera_position');
    expect(camera?.pill.label).not.toBe('Check camera position');
  });
});

describe('workspaceAgentIds (WS7-T10)', () => {
  it('lists every runtime this workspace owns, revoked and offline included, lower-cased', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      agents: [
        {
          id: 'AGENT-ONLINE',
          status: 'paired',
          version: '0.1.2',
          lastHeartbeatAt: '2026-07-30T11:59:00.000Z',
        },
        { id: 'agent-offline', status: 'paired', version: '0.1.2', lastHeartbeatAt: null },
        { id: 'agent-revoked', status: 'revoked', version: '0.1.2', lastHeartbeatAt: null },
      ],
    });
    expect(hub.workspaceAgentIds).toEqual(['agent-online', 'agent-offline', 'agent-revoked']);
  });
});

describe('a room with two network cameras (WS1-T4)', () => {
  function shared(over: Partial<CameraHubInput['cameras'][number]> = {}): CameraHubInput {
    const original = input();
    return {
      ...original,
      cameras: [
        ...original.cameras,
        {
          id: 'camera-2',
          roomId: 'room-1',
          status: 'paused',
          connectionType: 'rtsp',
          agentRef: 'agent-1',
          lastSeenAt: null,
          ...over,
        },
      ],
    };
  }

  it('keeps the watching camera watching and names the fix', () => {
    const hub = buildCameraHub(shared());
    const watching = hub.cameras.find((camera) => camera.id === 'camera-1');

    expect(watching).toMatchObject({
      state: 'monitoring',
      condition: 'shares_a_room',
      pill: { label: 'Shares a room', tone: 'is-warn', showsLastEvent: false },
      lastError:
        'Supply room has more than one camera, so readings here can’t change counts. Move or remove one camera.',
    });
    // The paused one keeps its own pill and action, with the same explanation.
    expect(hub.cameras.find((camera) => camera.id === 'camera-2')).toMatchObject({
      state: 'paused',
      condition: 'shares_a_room',
      pill: { label: 'Paused' },
      nextAction: { kind: 'resume' },
    });
    expect(hub.coverage).toEqual({ watching: 1, attention: 1, total: 2 });
  });

  it('counts a camera hidden from the list, as the database does', () => {
    const hub = buildCameraHub(shared({ setupDismissed: true }));
    expect(hub.cameras.find((camera) => camera.id === 'camera-1')?.condition).toBe('shares_a_room');
  });

  it('never counts a retired browser camera beside a network camera', () => {
    const hub = buildCameraHub(shared({ connectionType: 'webcam', agentRef: null }));
    expect(hub.cameras.find((camera) => camera.id === 'camera-1')?.condition).toBeNull();
  });

  it('outranks used-up AI credit and yields to a Helper that is not reading', () => {
    const credit = buildCameraHub({ ...shared(), aiCreditExhausted: true });
    expect(credit.cameras.find((camera) => camera.id === 'camera-1')?.condition).toBe(
      'shares_a_room',
    );
    const original = shared();
    const notReading = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({
        ...agent,
        version: '0.3.18',
        recognition: {
          ready: false,
          fault: 'Not reading.',
          reportedAt: '2026-07-30T11:59:30.000Z',
        },
      })),
    });
    expect(notReading.cameras.find((camera) => camera.id === 'camera-1')?.condition).toBe(
      'not_reading',
    );
  });
});

describe('a Helper that stopped cleanly (WS12-T5)', () => {
  function stopped(
    stop: { at: string; reason: CameraHubInput['agents'][number]['lastStopReason'] },
    heartbeat = '2026-07-30T11:59:40.000Z',
  ): CameraHubInput {
    const original = input({ aiCreditExhausted: true });
    return {
      ...original,
      agents: original.agents.map((agent) => ({
        ...agent,
        status: 'offline',
        lastHeartbeatAt: heartbeat,
        lastStoppedAt: stop.at,
        lastStopReason: stop.reason,
      })),
    };
  }

  it('is offline at once, with why and how long ago from the hub’s own now', () => {
    // Its last heartbeat is 20 s old, well inside the 3-minute online window.
    const hub = buildCameraHub(stopped({ at: '2026-07-30T11:59:50.000Z', reason: 'app_quit' }));

    expect(hub.helper).toMatchObject({
      state: 'offline',
      nextAction: { kind: 'recheck', label: 'Check again' },
      lastStop: { reason: 'app_quit', at: '2026-07-30T11:59:50.000Z', ago: 'just now' },
    });
    expect(hub.helpers[0]?.state).toBe('offline');
    // Its camera is not watching, and its row defers to the runtime card.
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      condition: 'runtime_stopped',
      lastError: null,
      pill: { tone: 'is-warn' },
    });
    expect(hub.coverage.watching).toBe(0);
    expect(hub.aiCreditExhausted).toBe(false);
  });

  it('says how long ago an older stop was', () => {
    const hub = buildCameraHub(
      stopped(
        { at: '2026-07-30T10:00:00.000Z', reason: 'system_shutdown' },
        '2026-07-30T09:59:30.000Z',
      ),
    );
    expect(hub.helper.lastStop).toMatchObject({ reason: 'system_shutdown', ago: '2h ago' });
  });

  it('is online again once a heartbeat arrives after the stop', () => {
    const original = stopped({ at: '2026-07-30T11:58:00.000Z', reason: 'app_quit' });
    const hub = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, status: 'online' })),
    });
    expect(hub.helper.state).toBe('online');
    expect(hub.helper.lastStop).toBeUndefined();
    expect(hub.cameras[0]?.condition).toBe('ai_credit');
  });

  it('leaves a revoked Helper revoked', () => {
    const original = stopped({ at: '2026-07-30T11:59:50.000Z', reason: 'app_quit' });
    const hub = buildCameraHub({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, status: 'revoked' })),
    });
    expect(hub.helper.state).toBe('revoked');
    expect(hub.helper.lastStop).toBeUndefined();
  });

  it('reads an input without stop fields exactly as before', () => {
    const hub = buildCameraHub(input());
    expect(hub.helper.state).toBe('online');
    expect(hub.helper.lastStop).toBeUndefined();
  });
});

describe('manage affordances', () => {
  it('offers every non-reserved room as a move target', () => {
    const hub = buildCameraHub(
      input({
        rooms: [
          { id: 'room-1', name: 'Supply room' },
          { id: 'room-2', name: 'Pantry' },
          { id: 'room-3', name: 'Stock room' },
          { id: 'room-4', name: 'Unassigned' },
          { id: 'room-5', name: 'Receiving' },
        ],
      }),
    );
    expect(hub.assignableRooms).toEqual([
      { id: 'room-1', name: 'Supply room' },
      { id: 'room-2', name: 'Pantry' },
      { id: 'room-3', name: 'Stock room' },
    ]);
    expect(hub.roomCount).toBe(3);
  });

  it('marks network-discovered cameras as rediscoverable, webcams as not', () => {
    // The helper re-inserts any RTSP camera it can still see, so removal is not
    // permanent for those; a browser webcam has no sweep that could bring it back.
    expect(buildCameraHub(input()).cameras[0]?.rediscoverable).toBe(true);

    const webcam = buildCameraHub(
      input({
        cameras: [
          {
            id: 'camera-1',
            roomId: 'room-1',
            status: 'active',
            connectionType: 'webcam',
            agentRef: null,
            lastSeenAt: '2026-07-30T11:59:00.000Z',
          },
        ],
      }),
    ).cameras[0];
    expect(webcam?.rediscoverable).toBe(false);
  });
});

describe('camera identity', () => {
  // Three discovered cameras used to render as three identical "Camera ·
  // Network camera" rows; hardware identity is what lets an operator tell the
  // pantry Reolink from the dock Reolink before either has a name.
  function identityInput(
    camera: Partial<CameraHubInput['cameras'][number]>,
  ): CameraHubInput['cameras'][number] {
    return {
      id: 'camera-1',
      roomId: 'room-1',
      status: 'active',
      connectionType: 'rtsp',
      agentRef: 'agent-1',
      lastSeenAt: '2026-07-30T11:59:00.000Z',
      ...camera,
    };
  }

  it('derives a hardware identity line from brand and model only', () => {
    // Never a network address: staff cannot do anything with "192.168.86.42",
    // and it reads as a fault. The setup page's live view tells cameras apart.
    const camera = buildCameraHub(
      input({ cameras: [identityInput({ brand: 'Reolink', model: 'E1 Pro' })] }),
    ).cameras[0];
    expect(camera?.identity).toBe('Reolink E1 Pro');
  });

  it('uses the assigned room as its name and retains hardware as secondary identity', () => {
    const camera = buildCameraHub(
      input({ cameras: [identityInput({ brand: 'Reolink', model: 'E1 Pro' })] }),
    ).cameras[0];
    expect(camera?.label).toBe('Supply room');
    expect(camera?.identity).toBe('Reolink E1 Pro');
  });

  it('reflects a room rename without changing camera configuration', () => {
    const original = input();
    expect(buildCameraHub(original).cameras[0]?.label).toBe('Supply room');
    const renamed = {
      ...original,
      rooms: original.rooms.map((room) => ({ ...room, name: 'Main pantry' })),
    };
    expect(buildCameraHub(renamed).cameras[0]?.label).toBe('Main pantry');
  });

  it('reports no identity when nothing distinguishing is known', () => {
    const camera = buildCameraHub(input({ cameras: [identityInput({})], rooms: [] })).cameras[0];
    expect(camera?.label).toBe('Unassigned camera');
    expect(camera?.identity).toBeNull();
  });
});

describe('unrecognized changes', () => {
  it('explains catalog misses on the row without counting them as review work', () => {
    const hub = buildCameraHub(
      input({ pendingReviewCounts: { 'camera-1': 1 }, unrecognizedCounts: { 'camera-1': 29 } }),
    );
    expect(hub.cameras[0]).toMatchObject({ pendingReviewCount: 1, unrecognizedCount: 29 });
    expect(hub.totalPendingReviews).toBe(1);
  });

  it('defaults to zero when the loader supplies no counts', () => {
    expect(buildCameraHub(input()).cameras[0]?.unrecognizedCount).toBe(0);
  });
});

describe('buildWatchPill', () => {
  // The pill exists so a non-technical operator can tell at a glance that a
  // connected camera is actually alive — plain words, and the last-event age
  // whenever there is one to show.
  it('celebrates a monitoring camera with its last event age', () => {
    expect(buildWatchPill('monitoring', '2026-07-30T11:58:00.000Z', null, NOW)).toEqual({
      label: 'Watching · last event 2m ago',
      tone: 'is-pos',
      showsLastEvent: true,
    });
  });

  it('keeps a quiet connected camera watching, with an honest older age', () => {
    expect(buildWatchPill('connected', '2026-07-30T09:00:00.000Z', null, NOW)).toEqual({
      label: 'Watching · last event 3h ago',
      tone: 'is-aqua',
      showsLastEvent: true,
    });
  });

  it('says so plainly when a connected camera has never fired', () => {
    expect(buildWatchPill('connected', null, null, NOW)).toEqual({
      label: 'Watching · no events yet',
      tone: null,
      showsLastEvent: true,
    });
  });

  it('warns without alarm when a camera has simply stopped responding', () => {
    expect(buildWatchPill('error', '2026-07-30T10:00:00.000Z', null, NOW)).toEqual({
      label: 'Not responding · last event 2h ago',
      tone: 'is-warn',
      showsLastEvent: true,
    });
    expect(buildWatchPill('error', null, null, NOW)).toEqual({
      label: 'Not responding',
      tone: 'is-warn',
      showsLastEvent: false,
    });
  });

  it('keeps the red pill for a real detection error', () => {
    expect(buildWatchPill('error', '2026-07-30T11:58:00.000Z', 'Shelf blocked', NOW)).toEqual({
      label: 'Needs attention',
      tone: 'is-err',
      showsLastEvent: false,
    });
  });

  it('leaves paused and mid-setup states in their existing words', () => {
    expect(buildWatchPill('paused', '2026-07-30T11:58:00.000Z', null, NOW)).toEqual({
      label: 'Paused',
      tone: 'is-warn',
      showsLastEvent: false,
    });
    expect(buildWatchPill('needs_setup', null, null, NOW)).toEqual({
      label: 'Needs setup',
      tone: 'is-warn',
      showsLastEvent: false,
    });
  });

  it('is wired into every hub camera', () => {
    const hub = buildCameraHub(input());
    expect(hub.cameras[0]?.pill).toEqual({
      label: 'Watching · last event 2m ago',
      tone: 'is-pos',
      showsLastEvent: true,
    });
  });
});

describe('roomsWithNetworkCamera', () => {
  it('counts every network camera that holds a room, paused or not, and no browser camera', () => {
    const rooms = roomsWithNetworkCamera([
      { connectionType: 'rtsp', room: { id: 'pantry' } },
      { connectionType: 'rtsp', room: { id: 'office' } },
      { connectionType: 'webcam', room: { id: 'store' } },
      { connectionType: 'phone', room: { id: 'lobby' } },
      { connectionType: 'rtsp', room: null },
    ]);
    expect([...rooms].sort()).toEqual(['office', 'pantry']);
  });
});

describe('workspace clip authorization', () => {
  it('preserves the workspace authorization reason and clears it once enabled', () => {
    expect(
      buildCameraHub(
        input({
          hostedInferenceEnabled: false,
          inferenceDisabledReason: 'workspace_not_authorized',
        }),
      ),
    ).toMatchObject({
      inferenceDisabled: true,
      inferenceDisabledReason: 'workspace_not_authorized',
    });
    expect(
      buildCameraHub(
        input({
          hostedInferenceEnabled: true,
          inferenceDisabledReason: 'workspace_not_authorized',
        }),
      ),
    ).toMatchObject({ inferenceDisabled: false, inferenceDisabledReason: null });
  });
});

describe('current clip consent', () => {
  it.each(['online', 'offline', 'revoked'])(
    'keeps an unconfirmed camera configured and gives the next action ahead of a %s Helper',
    (status) => {
      const original = input();
      const hub = buildCameraHub({
        ...original,
        agents: original.agents.map((agent) => ({
          ...agent,
          status,
          lastHeartbeatAt: status === 'online' ? NOW.toISOString() : null,
        })),
        cameras: original.cameras.map((camera) => ({ ...camera, clipConsentCurrent: false })),
      });
      expect(hub.cameras[0]).toMatchObject({
        state: 'error',
        clipConsentNeeded: true,
        pill: { label: 'Needs your OK', tone: 'is-warn', showsLastEvent: false },
        lastError:
          'An owner or manager needs to confirm the camera notice for this camera on the Cameras page in ProcureMate Desktop.',
        nextAction: { kind: 'consent', label: 'Confirm the camera notice', cameraId: 'camera-1' },
      });
      expect(hub.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
      expect(countConfiguredCameras(hub.cameras)).toBe(1);
      expect(withCameraMonitoringStatus(hub, [], true).cameras[0]).toEqual(hub.cameras[0]);
      expect(
        withCameraMonitoringStatus(hub, [
          { cameraId: 'camera-1', state: 'stalled', loginNeeded: true },
        ]).cameras[0],
      ).toEqual(hub.cameras[0]);
    },
  );
  it('asks to confirm the notice, not to turn reading on, while clip reading is off', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      hostedInferenceEnabled: false,
      cameras: original.cameras.map((camera) => ({ ...camera, clipConsentCurrent: false })),
    });
    expect(hub.cameras[0]).toMatchObject({
      condition: 'clip_consent',
      pill: { label: 'Needs your OK', tone: 'is-warn', showsLastEvent: false },
      lastError:
        'An owner or manager needs to confirm the camera notice for this camera on the Cameras page in ProcureMate Desktop. It will then watch, but product reading stays off until ProcureMate switches it on.',
      nextAction: { kind: 'consent', label: 'Confirm the camera notice', cameraId: 'camera-1' },
    });
  });

  it('keeps a paused unconfirmed camera paused with its resume action', () => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      latestInferences: [],
      cameras: original.cameras.map((camera) => ({
        ...camera,
        status: 'paused',
        clipConsentCurrent: false,
      })),
    });
    expect(hub.cameras[0]).toMatchObject({
      state: 'paused',
      clipConsentNeeded: true,
      lastError: null,
      nextAction: { kind: 'resume' },
    });
  });
  it.each([true, undefined])('preserves watching when consent is %s', (clipConsentCurrent) => {
    const original = input();
    const hub = buildCameraHub({
      ...original,
      cameras: original.cameras.map((camera) => ({ ...camera, clipConsentCurrent })),
    });
    expect(hub.cameras[0]).toMatchObject({ state: 'monitoring', clipConsentNeeded: false });
  });
  it.each(['webcam', 'phone'])(
    'never asks for clip consent on a retired %s camera',
    (connectionType) => {
      const original = input();
      const hub = buildCameraHub({
        ...original,
        cameras: original.cameras.map((camera) => ({
          ...camera,
          connectionType,
          clipConsentCurrent: false,
          lastSeenAt: null,
        })),
        latestInferences: [],
      });
      expect(hub.cameras[0]).toMatchObject({
        clipConsentNeeded: false,
        pill: { label: 'Retired' },
        nextAction: null,
      });
    },
  );
});
