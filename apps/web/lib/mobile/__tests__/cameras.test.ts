import { describe, expect, it } from 'vitest';
import {
  buildCameraHub,
  type CameraHubCamera,
  type CameraHubModel,
  type HelperState,
} from '@/lib/cameras/camera-hub';
import { HELPER_STATE_COPY, HELPER_STATE_TONE, resolveHelperCopy } from '@/lib/cameras/helper-copy';
import { cameraHubToMobile, cameraToMobile, helperToMobile } from '../cameras';

const NOW = '2026-09-02T12:00:00.000Z';
const SHOWN = { helperSetupEnabled: true };
const GATED = { helperSetupEnabled: false };

function camera(overrides: Partial<CameraHubCamera> = {}): CameraHubCamera {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    label: 'Supply shelf',
    identity: 'Reolink E1 Pro',
    connectionType: 'rtsp',
    state: 'monitoring',
    pill: { label: 'Watching · last event 2m ago', tone: 'is-pos', showsLastEvent: true },
    room: { id: '44444444-4444-4444-8444-444444444444', name: 'Supply' },
    lastSeenAt: '2026-09-02T11:59:00.000Z',
    latestInferenceAt: '2026-09-02T11:58:00.000Z',
    pendingReviewCount: 2,
    unrecognizedCount: 1,
    lastError: null,
    nextAction: null,
    rediscoverable: true,
    clipConsentNeeded: false,
    dismissible: false,
    ...overrides,
  };
}

function hub(overrides: Partial<CameraHubModel> = {}): CameraHubModel {
  return {
    helper: {
      state: 'online',
      agentId: '11111111-1111-4111-8111-111111111111',
      version: '0.2.0',
      lastHeartbeatAt: '2026-09-02T11:59:30.000Z',
      nextAction: null,
    },
    helpers: [
      {
        agentId: '11111111-1111-4111-8111-111111111111',
        version: '0.2.0',
        lastHeartbeatAt: '2026-09-02T11:59:30.000Z',
        state: 'online',
        ownedCameraCount: 1,
      },
    ],
    multipleHelpersOnline: false,
    cameras: [
      camera(),
      camera({
        id: '77777777-7777-4777-8777-777777777777',
        label: 'Back hall',
        identity: null,
        state: 'needs_setup',
        pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
        room: null,
        latestInferenceAt: null,
        pendingReviewCount: 0,
        unrecognizedCount: 0,
        nextAction: { kind: 'link', label: 'Finish setup', href: '/camera/connect' },
      }),
    ],
    // Hidden discoveries stay hidden on the phone too: the web list only
    // shows these inside a manager-only "Dismissed cameras" disclosure.
    dismissedCameras: [
      camera({
        id: '88888888-8888-4888-8888-888888888888',
        label: 'Old discovery',
        state: 'needs_setup',
        dismissible: false,
      }),
    ],
    assignableRooms: [],
    roomCount: 2,
    inferenceDisabled: false,
    inferenceDisabledReason: null,
    coverage: { watching: 1, attention: 1, total: 2 },
    totalPendingReviews: 2,
    ...overrides,
  };
}

describe('cameraToMobile', () => {
  it('copies state, pill, room and counts untouched and carries nothing about how the camera is reached', () => {
    const mapped = cameraToMobile(camera());

    expect(mapped).toEqual({
      id: '66666666-6666-4666-8666-666666666666',
      label: 'Supply shelf',
      roomId: '44444444-4444-4444-8444-444444444444',
      roomName: 'Supply',
      state: 'monitoring',
      pill: { label: 'Watching · last event 2m ago', tone: 'is-pos' },
      lastSeenAt: '2026-09-02T11:59:00.000Z',
      latestEventAt: '2026-09-02T11:58:00.000Z',
      pendingReviewCount: 2,
      unrecognizedCount: 1,
      lastError: null,
    });
    // The exact key set: a new hub field never rides along by accident.
    expect(Object.keys(mapped).sort()).toEqual(
      [
        'id',
        'label',
        'roomId',
        'roomName',
        'state',
        'pill',
        'lastSeenAt',
        'latestEventAt',
        'pendingReviewCount',
        'unrecognizedCount',
        'lastError',
      ].sort(),
    );
    expect(JSON.stringify(mapped)).not.toMatch(/identity|connectionType|nextAction|Reolink/);
  });

  it('reads an unassigned camera as no room, keeping its error text and the bare neutral tone', () => {
    const mapped = cameraToMobile(
      camera({
        room: null,
        state: 'error',
        pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
        lastError: 'Stream could not be decoded',
      }),
    );
    expect(mapped).toMatchObject({
      roomId: null,
      roomName: null,
      state: 'error',
      lastError: 'Stream could not be decoded',
    });

    const quiet = cameraToMobile(
      camera({
        state: 'connected',
        pill: { label: 'Watching · no events yet', tone: null, showsLastEvent: true },
        latestInferenceAt: null,
      }),
    );
    expect(quiet.pill).toEqual({ label: 'Watching · no events yet', tone: null });
    expect(quiet.latestEventAt).toBeNull();
  });
});

describe('cameraHubToMobile', () => {
  it('keeps a credit-paused camera watching through the existing phone fields only', () => {
    const saved = camera();
    const agentId = hub().helper.agentId!;
    const model = buildCameraHub({
      now: new Date(NOW),
      minimumAgentVersion: '0.2.0',
      agents: [{ id: agentId, status: 'paired', version: '0.3.18', lastHeartbeatAt: NOW }],
      hostedInferenceEnabled: true,
      aiCreditExhausted: true,
      cameras: [
        {
          id: saved.id,
          status: 'active',
          connectionType: 'rtsp',
          roomId: saved.room!.id,
          agentRef: agentId,
          lastSeenAt: NOW,
        },
      ],
      rooms: [saved.room!],
      latestInferences: [
        { cameraId: saved.id, capturedAt: NOW, status: 'needs_review', error: null },
      ],
      pendingReviewCounts: {},
    });
    const status = cameraHubToMobile(model, NOW, SHOWN);
    expect(status.coverage).toEqual({ watching: 1, attention: 0, total: 1 });
    expect(status.cameras[0]).toMatchObject({
      state: 'monitoring',
      pill: { label: 'Can’t name products · AI credit used up', tone: 'is-warn' },
    });
    expect(status.cameras[0]?.lastError).toContain('AI credit is used up');
    expect(Object.keys(status.cameras[0]!).sort()).toEqual(
      Object.keys(cameraToMobile(saved)).sort(),
    );
    expect(status.cameras[0]).not.toHaveProperty('condition');
  });

  it('carries a position warning as pill and sentence only, never a placement field', () => {
    const saved = camera();
    const agentId = hub().helper.agentId!;
    const model = buildCameraHub({
      now: new Date(NOW),
      minimumAgentVersion: '0.2.0',
      agents: [{ id: agentId, status: 'paired', version: '0.3.19', lastHeartbeatAt: NOW }],
      hostedInferenceEnabled: true,
      cameras: [
        {
          id: saved.id,
          status: 'active',
          connectionType: 'rtsp',
          roomId: saved.room!.id,
          agentRef: agentId,
          lastSeenAt: NOW,
        },
      ],
      rooms: [saved.room!],
      latestInferences: [
        { cameraId: saved.id, capturedAt: NOW, status: 'needs_review', error: null },
      ],
      pendingReviewCounts: {},
      placementSummaries: [
        {
          cameraId: saved.id,
          monitoredSeconds: 14_400,
          windowsInsidePalm: 30,
          windowsRejected: 20,
          reachesSent: 0,
          sceneChecksMoved: 0,
          sceneChecksSteady: 3,
        },
      ],
    });
    const status = cameraHubToMobile(model, NOW, SHOWN);
    expect(status.cameras[0]).toMatchObject({
      state: 'monitoring',
      pill: { label: 'Check camera position', tone: 'is-warn' },
    });
    expect(status.cameras[0]?.lastError).toContain('none have gone in far enough to count');
    expect(status.cameras[0]).not.toHaveProperty('placement');
    expect(Object.keys(status.cameras[0]!).sort()).toEqual(
      Object.keys(cameraToMobile(saved)).sort(),
    );
  });

  it('projects a current login refusal ahead of older recognition errors using only existing phone fields', () => {
    const saved = camera();
    const agentId = hub().helper.agentId!;
    const model = buildCameraHub({
      now: new Date(NOW),
      minimumAgentVersion: '0.2.0',
      agents: [{ id: agentId, status: 'paired', version: '0.3.4', lastHeartbeatAt: NOW }],
      hostedInferenceEnabled: true,
      cameras: [
        {
          id: saved.id,
          status: 'active',
          connectionType: 'rtsp',
          roomId: saved.room!.id,
          agentRef: agentId,
          lastSeenAt: saved.lastSeenAt,
          lastCaptureFailureAt: NOW,
          lastCaptureFailureReason: 'login_rejected',
        },
      ],
      rooms: [saved.room!],
      latestInferences: [
        {
          cameraId: saved.id,
          capturedAt: saved.latestInferenceAt!,
          status: 'error',
          error: 'Recognition model unavailable',
        },
      ],
      pendingReviewCounts: { [saved.id]: 2 },
    });
    const status = cameraHubToMobile(model, NOW, SHOWN);
    expect(status.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(status.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Login needed', tone: 'is-warn' },
      pendingReviewCount: 2,
    });
    expect(status.cameras[0]?.lastError).toContain('enter the new login in Camera setup');
    expect(Object.keys(status.cameras[0]!).sort()).toEqual(
      Object.keys(cameraToMobile(saved)).sort(),
    );
    expect(status.cameras[0]).not.toHaveProperty('lastCaptureFailureReason');
    expect(status.cameras[0]).not.toHaveProperty('lastCaptureFailureAt');
  });

  it('projects capture failure and later frame recovery through the existing phone fields', () => {
    const failure = '2026-09-02T11:59:00.000Z';
    const modelFor = (lastSeenAt: string, monitoringResumedAt?: string) =>
      buildCameraHub({
        now: new Date(NOW),
        minimumAgentVersion: '0.2.0',
        agents: [{ id: 'agent-1', status: 'paired', version: '0.3.4', lastHeartbeatAt: NOW }],
        hostedInferenceEnabled: true,
        cameras: [
          {
            id: 'camera-1',
            status: 'active',
            connectionType: 'rtsp',
            roomId: 'room-1',
            agentRef: 'agent-1',
            lastSeenAt,
            lastCaptureFailureAt: failure,
            monitoringResumedAt,
          },
        ],
        rooms: [{ id: 'room-1', name: 'Supply room' }],
        latestInferences: [],
        pendingReviewCounts: {},
      });

    const failed = cameraHubToMobile(modelFor(failure), NOW, SHOWN);
    expect(failed.coverage).toEqual({ watching: 0, attention: 1, total: 1 });
    expect(failed.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Video interrupted', tone: 'is-warn' },
    });
    expect(failed.cameras[0]?.lastError).toContain('power and network');
    expect(failed.cameras[0]).not.toHaveProperty('lastCaptureFailureAt');

    for (const marker of ['2026-09-02T11:59:30Z', 'not a date']) {
      const waiting = cameraHubToMobile(modelFor(failure, marker), NOW, SHOWN);
      expect(waiting.coverage.watching).toBe(0);
      expect(waiting.cameras[0]?.pill.label).toBe('Waiting for video');
      expect(Object.keys(waiting.cameras[0]!).sort()).toEqual(
        Object.keys(failed.cameras[0]!).sort(),
      );
      expect(waiting.cameras[0]).not.toHaveProperty('monitoringResumedAt');
    }

    const recovered = cameraHubToMobile(modelFor(NOW), NOW, SHOWN);
    expect(recovered.coverage).toEqual({ watching: 1, attention: 0, total: 1 });
    expect(recovered.cameras[0]).toMatchObject({
      state: 'connected',
      pill: { label: 'Watching · no events yet' },
      lastError: null,
    });
  });

  it('maps the visible cameras, coverage and review total, and leaves dismissed cameras out', () => {
    const status = cameraHubToMobile(hub(), NOW, SHOWN);

    expect(status.generatedAt).toBe(NOW);
    expect(status.cameras.map((row) => row.label)).toEqual(['Supply shelf', 'Back hall']);
    expect(status.cameras.map((row) => row.id)).not.toContain(
      '88888888-8888-4888-8888-888888888888',
    );
    expect(status.coverage).toEqual({ watching: 1, attention: 1, total: 2 });
    expect(status.totalPendingReviews).toBe(2);
    expect(status.inferenceDisabled).toBe(false);
    // One configured camera (the other is mid-setup), one watching — the web
    // card's description for exactly that, not the bare "online" baseline.
    expect(status.helper).toEqual({
      state: 'online',
      tone: 'is-pos',
      label: 'Online',
      title: 'Camera runtime is online',
      description: '1 of 1 camera is actively watching.',
      version: '0.2.0',
      lastSeenAt: '2026-09-02T11:59:30.000Z',
    });
    expect(JSON.stringify(status)).not.toMatch(/agentId|helpers|assignableRooms|dismissed/);
  });

  it('withholds the runtime line for a session the web hides its runtime card from', () => {
    const status = cameraHubToMobile(
      hub({ helper: { ...hub().helper, state: 'offline' } }),
      NOW,
      GATED,
    );

    expect(status.helper).toBeNull();
    // Everything else is unaffected by the gate — the hub is for every role.
    expect(status.cameras).toHaveLength(2);
    expect(status.coverage).toEqual({ watching: 1, attention: 1, total: 2 });
    expect(JSON.stringify(status)).not.toMatch(/runtime|Offline|not reporting/);
  });

  it.each<HelperState>(['not_installed', 'offline', 'update_required', 'revoked'])(
    'says exactly what the web card says for a %s runtime',
    (state) => {
      const status = cameraHubToMobile(
        hub({
          helper: { state, agentId: null, version: null, lastHeartbeatAt: null, nextAction: null },
        }),
        NOW,
        SHOWN,
      );
      expect(status.helper).toEqual({
        state,
        tone: HELPER_STATE_TONE[state],
        ...HELPER_STATE_COPY[state],
        version: null,
        lastSeenAt: null,
      });
    },
  );

  it.each<[string, Partial<CameraHubModel>]>([
    [
      'a revoked runtime that must update before it can pair again',
      {
        helper: {
          state: 'revoked',
          agentId: null,
          version: '0.1.9',
          lastHeartbeatAt: '2026-09-01T12:00:00.000Z',
          nextAction: {
            kind: 'link',
            label: 'Update ProcureMate Desktop first',
            href: '/desktop',
          },
        },
        helpers: [],
      },
    ],
    [
      'two runtimes online at once',
      {
        multipleHelpersOnline: true,
        helpers: [
          {
            agentId: '11111111-1111-4111-8111-111111111111',
            version: '0.2.0',
            lastHeartbeatAt: '2026-09-02T11:59:30.000Z',
            state: 'online',
            ownedCameraCount: 1,
          },
          {
            agentId: '22222222-2222-4222-8222-222222222222',
            version: '0.1.30',
            lastHeartbeatAt: '2026-09-02T11:59:00.000Z',
            state: 'online',
            ownedCameraCount: 0,
          },
        ],
      },
    ],
    [
      'an online runtime with no cameras past setup',
      {
        cameras: [
          camera({
            state: 'needs_setup',
            pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
          }),
        ],
        coverage: { watching: 0, attention: 1, total: 1 },
      },
    ],
    [
      'an online runtime whose configured cameras are not watching',
      {
        cameras: [
          camera({
            state: 'error',
            pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
          }),
        ],
        coverage: { watching: 0, attention: 1, total: 1 },
      },
    ],
  ])('renders the web card’s override for %s', (_label, overrides) => {
    const model = hub(overrides);
    const status = cameraHubToMobile(model, NOW, SHOWN);
    const expected = resolveHelperCopy({
      helper: model.helper,
      helpers: model.helpers,
      multipleHelpersOnline: model.multipleHelpersOnline,
      configuredCameraCount: model.cameras.filter((row) => row.state !== 'needs_setup').length,
      watchingCameraCount: model.coverage.watching,
    });
    expect(status.helper).toMatchObject({
      state: model.helper.state,
      tone: expected.tone,
      label: expected.label,
      title: expected.title,
      description: expected.description,
    });
  });

  it('pins the override words themselves, so the phone can be read against the web card', () => {
    const revoked = helperToMobile(
      hub({
        helper: {
          state: 'revoked',
          agentId: null,
          version: '0.1.9',
          lastHeartbeatAt: null,
          nextAction: { kind: 'link', label: 'Update first', href: '/desktop' },
        },
        helpers: [],
      }),
    );
    expect(revoked).toMatchObject({
      state: 'revoked',
      tone: 'is-warn',
      label: 'Update first',
      title: 'Update before reconnecting',
      description: `Update this camera runtime on the facility computer, then reconnect it with this workspace. In ProcureMate Desktop, choose Check for updates… from the tray icon (Windows) or the ProcureMate menu (Mac). An older standalone Camera Helper can’t update itself: install ProcureMate Desktop on that computer.`,
    });

    const crowded = helperToMobile(
      hub({
        multipleHelpersOnline: true,
        helpers: [
          { ...hub().helpers[0]!, agentId: 'a' },
          { ...hub().helpers[0]!, agentId: 'b' },
        ],
      }),
    );
    expect(crowded).toMatchObject({
      state: 'online',
      tone: 'is-warn',
      label: '2 online',
      title: '2 camera runtimes are online',
    });

    const idle = helperToMobile(
      hub({ cameras: [], coverage: { watching: 0, attention: 0, total: 0 } }),
    );
    expect(idle).toMatchObject({
      tone: 'is-pos',
      title: 'Camera runtime is online — no cameras connected',
      description: 'The runtime is ready. Add a camera and select its shelf area.',
    });
  });

  it('tells the phone why the runtime stopped through the same description field only', () => {
    const plain = helperToMobile(hub({ helper: { ...hub().helper, state: 'offline' } }));
    const stopped = helperToMobile(
      hub({
        helper: {
          ...hub().helper,
          state: 'offline',
          lastStop: { reason: 'app_quit', at: NOW, ago: 'just now' },
        },
      }),
    );
    expect(stopped.description).toBe(
      'ProcureMate was closed on the facility computer just now. Open ProcureMate there to resume monitoring.',
    );
    expect(Object.keys(stopped).sort()).toEqual(Object.keys(plain).sort());
    expect(stopped).not.toHaveProperty('lastStop');
  });

  it('carries the inference switch so the phone never says watching while nothing is recorded', () => {
    const status = cameraHubToMobile(hub({ inferenceDisabled: true }), NOW, SHOWN);
    expect(status.inferenceDisabled).toBe(true);
    expect(cameraHubToMobile(hub({ inferenceDisabled: true }), NOW, GATED).inferenceDisabled).toBe(
      true,
    );
  });

  it('reads an empty hub as no cameras with an honest zero coverage', () => {
    const status = cameraHubToMobile(
      hub({
        cameras: [],
        dismissedCameras: [],
        coverage: { watching: 0, attention: 0, total: 0 },
        totalPendingReviews: 0,
      }),
      NOW,
      SHOWN,
    );
    expect(status.cameras).toEqual([]);
    expect(status.coverage).toEqual({ watching: 0, attention: 0, total: 0 });
    expect(status.totalPendingReviews).toBe(0);
  });
});

it('maps a consent-needed camera through the unchanged installed-phone contract', () => {
  const instruction =
    'An owner or manager needs to confirm the camera notice for this camera on the Cameras page in ProcureMate Desktop.';
  const pending = camera({
    state: 'error',
    clipConsentNeeded: true,
    pill: { label: 'Needs your OK', tone: 'is-warn', showsLastEvent: false },
    lastError: instruction,
    nextAction: { kind: 'consent', cameraId: 'camera', label: 'Confirm the camera notice' },
  });
  const actual = cameraToMobile(pending);
  expect(actual).toMatchObject({
    state: 'error',
    pill: { label: 'Needs your OK' },
    lastError: instruction,
  });
  expect(Object.keys(actual).sort()).toEqual(Object.keys(cameraToMobile(camera())).sort());
  expect(actual).not.toHaveProperty('clipConsentNeeded');
  expect(actual).not.toHaveProperty('nextAction');
});
