import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolError } from '@/lib/chat/sanitize';
import type { CameraHubCamera, CameraHubModel } from '@/lib/cameras/camera-hub';
import { listCamerasRead, pauseCamera, removeCamera, resumeCamera } from '../cameras';
import type { ActionContext } from '../index';
import type * as Monitoring from '@/lib/cameras/monitoring';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { ClipConsentRequiredError } from '@/lib/cameras/monitoring';

const mocks = vi.hoisted(() => ({
  loadCameraHub: vi.fn(),
  setCameraMonitoring: vi.fn(),
  deleteCamera: vi.fn(),
}));

vi.mock('@/lib/cameras/camera-hub-load', () => ({ loadCameraHub: mocks.loadCameraHub }));
vi.mock('@/lib/cameras/monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof Monitoring>()),
  setCameraMonitoring: mocks.setCameraMonitoring,
}));
vi.mock('@/lib/cameras/delete-camera', () => ({ deleteCamera: mocks.deleteCamera }));
// The same server policy the web /camera page reads; pinned so the tests prove
// the tools forward it rather than inventing their own thresholds.
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.2.0',
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
  },
}));

const PANTRY_CAM = '11111111-1111-4111-8111-111111111111';
const SECOND_CAM = '22222222-2222-4222-8222-222222222222';
const DESK_CAM = '33333333-3333-4333-8333-333333333333';
const MISSING_CAM = '99999999-9999-4999-8999-999999999999';
const PANTRY = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-09-13T12:00:00.000Z';

const session = {
  userId: 'u-1',
  email: 'manager@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

/**
 * The one query this file makes outside the hub: the workspace's vision
 * auto-apply setting, read exactly the way the review page reads it. Default
 * off — the product default, and a missing row.
 */
let autoApplySetting: { value: unknown } | null = null;
/** resume-camera's other read: the camera's clip OK. Current by default. */
const CURRENT_NOTICE = {
  connection_type: 'rtsp',
  frame_egress_acknowledged_at: '2026-10-01T00:00:00Z',
  frame_egress_acknowledged_by: 'owner',
  frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
};
let cameraNotice: Record<string, unknown> | null = CURRENT_NOTICE;
interface SettingChain {
  select: () => SettingChain;
  eq: () => SettingChain;
  maybeSingle: () => Promise<{ data: unknown; error: null }>;
}
const sb = {
  from: vi.fn((table: string) => {
    if (table !== 'org_settings' && table !== 'cameras') {
      throw new Error(`unexpected table read: ${table}`);
    }
    const chain: SettingChain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: () =>
        Promise.resolve({
          data: table === 'cameras' ? cameraNotice : autoApplySetting,
          error: null,
        }),
    };
    return chain;
  }),
};
const ctx = { sb, session, origin: 'http://test' } as unknown as ActionContext;

function camera(over: Partial<CameraHubCamera> = {}): CameraHubCamera {
  return {
    id: PANTRY_CAM,
    label: 'Pantry 1',
    identity: 'Reolink E1 Pro',
    connectionType: 'rtsp',
    state: 'monitoring',
    pill: { label: 'Watching · last event 12m ago', tone: 'is-pos', showsLastEvent: true },
    room: { id: PANTRY, name: 'Pantry' },
    lastSeenAt: '2026-09-13T11:55:00.000Z',
    latestInferenceAt: '2026-09-13T11:48:00.000Z',
    pendingReviewCount: 2,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: null,
    rediscoverable: true,
    clipConsentNeeded: false,
    ...over,
  };
}

function hub(cameras: CameraHubCamera[]): CameraHubModel {
  return {
    helper: {
      state: 'online',
      agentId: 'agent-1',
      version: '0.2.0',
      lastHeartbeatAt: '2026-09-13T11:59:00.000Z',
      nextAction: null,
    },
    helpers: [],
    multipleHelpersOnline: false,
    cameras,
    dismissedCameras: [],
    assignableRooms: [],
    roomCount: 1,
    inferenceDisabled: false,
    inferenceDisabledReason: null,
    coverage: { watching: cameras.length, attention: 0, total: cameras.length },
    totalPendingReviews: cameras.reduce((n, c) => n + c.pendingReviewCount, 0),
  };
}

/** The proposal a build staged, or a failure if it staged nothing. */
function proposalOf(result: Awaited<ReturnType<typeof pauseCamera.build>>) {
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

function rowValue(rows: { label: string; value: string }[], label: string): string | undefined {
  return rows.find((r) => r.label === label)?.value;
}

beforeEach(() => {
  vi.clearAllMocks();
  autoApplySetting = null;
  cameraNotice = CURRENT_NOTICE;
  // The read turns timestamps into ages at the server clock, so the clock is
  // pinned and the ages are asserted literally rather than as "some string".
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  mocks.loadCameraHub.mockResolvedValue(hub([camera()]));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('list-cameras', () => {
  it('reads the one canonical camera view, with the same policy the Cameras page uses', async () => {
    await listCamerasRead.run(ctx, {});

    expect(mocks.loadCameraHub).toHaveBeenCalledTimes(1);
    expect(mocks.loadCameraHub).toHaveBeenCalledWith(
      sb,
      'org-1',
      '0.2.0',
      { enabled: true, reason: null },
      new Date(NOW),
    );
  });

  it('projects the id, the room-derived name, the page’s own status line, and the queue', async () => {
    const result = await listCamerasRead.run(ctx, {});

    expect(result).toEqual({
      data: {
        cameras: [
          {
            id: PANTRY_CAM,
            name: 'Pantry 1',
            room: 'Pantry',
            state: 'monitoring',
            status: 'Watching · last event 12m ago',
            note: null,
            lastSeen: '5m ago',
            lastEvent: '12m ago',
            pendingReviews: 2,
            rediscoverable: true,
            retired: false,
          },
        ],
        analysisDisabled: false,
        analysisDisabledReason: null,
        cameraRuntime: 'online',
      },
      resultCount: 1,
    });
  });

  it('relays the row’s own explanation as the camera’s note', async () => {
    const credit =
      'This workspace’s AI credit is used up, so the camera can’t name what moves on the shelf.';
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          pill: {
            label: 'Can’t name products · AI credit used up',
            tone: 'is-warn',
            showsLastEvent: false,
          },
          lastError: credit,
        }),
      ]),
    );

    const result = (await listCamerasRead.run(ctx, {})) as {
      data: { cameras: { state: string; status: string; note: string | null }[] };
    };

    expect(result.data.cameras[0]).toMatchObject({
      state: 'monitoring',
      status: 'Can’t name products · AI credit used up',
      note: credit,
    });
  });

  it('relays that this deployment records nothing, which no camera row can show', async () => {
    // The Cameras page prints a banner for exactly this; a tool that answers
    // "is my camera working" from the rows alone would say yes while nothing
    // any camera sees is being recorded.
    mocks.loadCameraHub.mockResolvedValue({ ...hub([camera()]), inferenceDisabled: true });

    const result = (await listCamerasRead.run(ctx, {})) as { data: { analysisDisabled: boolean } };

    expect(result.data.analysisDisabled).toBe(true);
  });

  it.each(['not_configured', 'workspace_not_authorized'] as const)(
    'explains the shared analysis-disabled reason %s',
    async (reason) => {
      mocks.loadCameraHub.mockResolvedValue({
        ...hub([camera()]),
        inferenceDisabled: true,
        inferenceDisabledReason: reason,
      });
      const result = await listCamerasRead.run(ctx, {});
      expect(result).toMatchObject({
        data: { analysisDisabled: true, analysisDisabledReason: reason },
      });
      expect(listCamerasRead.tool.description).toContain(reason);
    },
  );

  it('names the camera runtime, so a dead helper is not read as a watching camera', async () => {
    const base = hub([camera()]);
    mocks.loadCameraHub.mockResolvedValue({
      ...base,
      helper: { ...base.helper, state: 'offline' },
    });

    const result = (await listCamerasRead.run(ctx, {})) as { data: { cameraRuntime: string } };

    expect(result.data.cameraRuntime).toBe('offline');
  });

  it('says in the tool description that both workspace-wide facts must be relayed', () => {
    // The model only relays what the description tells it to; a field it is
    // never told to read is a field it will drop when answering "is it working".
    expect(listCamerasRead.tool.description).toContain('analysisDisabled');
    expect(listCamerasRead.tool.description).toContain('cameraRuntime');
  });

  it('says a camera has never been seen rather than inventing an age', async () => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          lastSeenAt: null,
          latestInferenceAt: null,
          room: null,
          label: 'Unassigned camera',
        }),
      ]),
    );

    const result = (await listCamerasRead.run(ctx, {})) as {
      data: {
        cameras: { room: string | null; lastSeen: string | null; lastEvent: string | null }[];
      };
    };

    expect(result.data.cameras[0]).toMatchObject({ room: null, lastSeen: null, lastEvent: null });
  });

  it('fails loudly when the camera read fails, instead of reporting no cameras', async () => {
    mocks.loadCameraHub.mockRejectedValue(new Error('Camera status could not be loaded'));

    await expect(listCamerasRead.run(ctx, {})).rejects.toThrow('Camera status could not be loaded');
  });
});

describe('retired browser cameras', () => {
  // The hub reads every legacy webcam or phone camera that is not watching as
  // Retired (state `error`) whatever its stored status, and hides pause and resume
  // for it. Chat must refuse the same cameras, or a camera already paused in the
  // database would get a pause card and a receipt for a write that changed nothing.
  const retired = (connectionType: 'webcam' | 'phone') =>
    camera({
      connectionType,
      identity: null,
      state: 'error',
      pill: { label: 'Retired', tone: 'is-warn', showsLastEvent: false },
      rediscoverable: false,
    });

  it('marks them retired in list-cameras, and says what that means', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([retired('webcam')]));

    const result = (await listCamerasRead.run(ctx, {})) as {
      data: { cameras: { retired: boolean; status: string }[] };
    };

    expect(result.data.cameras[0]).toMatchObject({ retired: true, status: 'Retired' });
    expect(listCamerasRead.tool.description).toMatch(/retired \(a webcam or phone/);
  });

  it.each(['webcam', 'phone'] as const)(
    'refuses to pause or resume a retired %s camera and points to removing it',
    async (connectionType) => {
      mocks.loadCameraHub.mockResolvedValue(hub([retired(connectionType)]));

      for (const step of [
        () => pauseCamera.build(ctx, { cameraId: PANTRY_CAM }),
        () => pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM }),
        () => resumeCamera.build(ctx, { cameraId: PANTRY_CAM }),
        () => resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM }),
      ]) {
        await expect(step()).rejects.toThrow(
          /no longer supports.*Remove it from Cameras \(Manage → Remove camera\), or ask me to remove it\./,
        );
      }
      expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
    },
  );

  it('refuses to pause a browser camera even while the hub still reads it as watching', async () => {
    // Possible for a few minutes after retirement (and the QA fixture seeds it).
    // Once paused it would read as Retired with no resume, so "until it is
    // resumed" could never come true — the Cameras page offers no pause either.
    mocks.loadCameraHub.mockResolvedValue(
      hub([camera({ connectionType: 'webcam', state: 'connected', rediscoverable: false })]),
    );

    for (const step of [
      () => pauseCamera.build(ctx, { cameraId: PANTRY_CAM }),
      () => pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM }),
    ]) {
      await expect(step()).rejects.toThrow(/no longer supports/);
    }
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('keeps the internal browser-camera flag out of list-cameras', async () => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([camera({ connectionType: 'webcam', state: 'connected', rediscoverable: false })]),
    );

    const result = (await listCamerasRead.run(ctx, {})) as {
      data: { cameras: Record<string, unknown>[] };
    };

    expect(result.data.cameras[0]).toMatchObject({ retired: false });
    expect(result.data.cameras[0]).not.toHaveProperty('browserCamera');
  });
});

describe('camera tool gates', () => {
  it('leaves the read ungated and admin-gates every write, exactly as the routes do', () => {
    // GET /camera has no role gate (it only hides buttons); PATCH and DELETE
    // /api/cameras/[id] both refuse staff with canAdminister.
    expect(listCamerasRead.tool.adminOnly).toBeUndefined();
    for (const action of [pauseCamera, resumeCamera, removeCamera]) {
      expect(action.tool.adminOnly).toBe(true);
      expect(action.tool.capability).toBeUndefined();
    }
  });
});

describe('pause-camera', () => {
  it('stages a card that names the camera, its room and what it is doing now', async () => {
    const proposal = proposalOf(await pauseCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.kind).toBe('camera.pause');
    expect(proposal.display.title).toBe('Pause monitoring on Pantry 1');
    expect(rowValue(proposal.display.rows, 'Camera')).toBe('Pantry 1');
    expect(rowValue(proposal.display.rows, 'Room')).toBe('Pantry');
    expect(rowValue(proposal.display.rows, 'Now')).toBe('Watching · last event 12m ago');
    expect(rowValue(proposal.display.rows, 'Waiting for review')).toBe('2 detections');
    expect(proposal.payload).toEqual({ cameraId: PANTRY_CAM });
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('promises no count moves, and says the review queue is left alone', async () => {
    const proposal = proposalOf(await pauseCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.display.consequence).toContain('applies and discards nothing');
    expect(proposal.display.consequence).toContain('waiting for review stays');
  });

  it('refuses a camera that is already paused instead of staging a card that changes nothing', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([camera({ state: 'paused' })]));

    await expect(pauseCamera.build(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      'Pantry 1 is already paused',
    );
  });

  it('refuses an id this workspace has no camera for', async () => {
    await expect(pauseCamera.build(ctx, { cameraId: MISSING_CAM })).rejects.toThrow(
      'No such camera — list-cameras shows the ids.',
    );
  });

  it('refuses a camera that has never watched, instead of a card claiming monitoring stops', async () => {
    // A discovered camera is not watching, so "Monitoring stops" is false — and
    // the write is not harmless: its status stops being `discovered`, which
    // takes the Dismiss control off the setup list for good.
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          state: 'needs_setup',
          pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
        }),
      ]),
    );

    await expect(pauseCamera.build(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      "Pantry 1 isn't watching — it is still waiting for setup, so there is nothing to pause",
    );
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('refuses a camera already paused in the database whose room has since gone', async () => {
    // The stored status is `paused`, but with the room removed the camera reads
    // `needs_setup`: pausing again would write nothing and still hand back a
    // receipt saying it was paused — and resume-camera would then refuse the
    // same camera for not being paused.
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          state: 'needs_setup',
          room: null,
          label: 'Unassigned camera',
          pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
        }),
      ]),
    );

    await expect(pauseCamera.build(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      "Unassigned camera isn't watching — it is still waiting for setup",
    );
  });

  it('stops at confirm when the camera stopped being set up between staging and confirming', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([camera({ state: 'needs_setup' })]));

    await expect(pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      "isn't watching",
    );
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('still pauses a set-up camera that is not responding — that is what keeps it off', async () => {
    // Its row is still `active`, so the camera runtime is handed its config on
    // every sync and it resumes by itself the moment the runtime returns.
    // Pausing is the only thing that stops that, and the card names the state.
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          state: 'error',
          pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
        }),
      ]),
    );
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'paused',
      label: 'Pantry 1',
    });

    const proposal = proposalOf(await pauseCamera.build(ctx, { cameraId: PANTRY_CAM }));
    expect(rowValue(proposal.display.rows, 'Now')).toBe('Not responding');

    await expect(pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM })).resolves.toContain('✓ Paused');
  });

  it('pauses through the shared seam and names the camera from the row the write returned', async () => {
    // The write's own return value, not the card's copy: the room may have been
    // renamed, or a sibling added, between staging and confirming.
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'paused',
      label: 'Galley 1',
    });

    const receipt = await pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(mocks.setCameraMonitoring).toHaveBeenCalledWith(sb, 'org-1', PANTRY_CAM, 'paused');
    expect(receipt).toBe(
      '✓ Paused monitoring on Galley 1 — it reports no shelf changes until it is resumed.',
    );
  });

  it('refuses at confirm when someone paused it first, rather than claiming a second pause', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([camera({ state: 'paused' })]));

    await expect(pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      'Pantry 1 is already paused',
    );
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('does not claim a pause the row does not show', async () => {
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });

    await expect(pauseCamera.confirm(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      'monitoring did not pause',
    );
  });
});

describe('resume-camera', () => {
  beforeEach(() => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera({
          state: 'paused',
          pill: { label: 'Paused', tone: 'is-warn', showsLastEvent: false },
        }),
      ]),
    );
  });

  it('stages a card and states that confirming moves no count by itself', async () => {
    const proposal = proposalOf(await resumeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.kind).toBe('camera.resume');
    expect(proposal.display.title).toBe('Resume monitoring on Pantry 1');
    expect(rowValue(proposal.display.rows, 'Now')).toBe('Paused');
    expect(proposal.display.consequence).toContain('changes no count by itself');
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('refuses a camera that is not paused, saying what it is doing instead', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([camera({ state: 'needs_setup' })]));

    await expect(resumeCamera.build(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      "Pantry 1 isn't paused — it is still waiting for setup",
    );
  });

  it('resumes through the room-validating seam and says it is watching once it really is', async () => {
    mocks.loadCameraHub
      .mockResolvedValueOnce(hub([camera({ state: 'paused' })]))
      .mockResolvedValueOnce(hub([camera()]));
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });

    const receipt = await resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(mocks.setCameraMonitoring).toHaveBeenCalledWith(sb, 'org-1', PANTRY_CAM, 'active');
    expect(receipt).toBe('✓ Resumed monitoring on Pantry 1 — it is watching again.');
  });

  it('does not claim a camera is watching when the page one click away says otherwise', async () => {
    // `status = 'active'` is the database accepting the change, not a camera
    // watching: with the helper machine off for a week the Cameras page reads
    // "Not responding", and a manager who believes the short receipt stops
    // counting that shelf by hand.
    mocks.loadCameraHub
      .mockResolvedValueOnce(hub([camera({ state: 'paused' })]))
      .mockResolvedValueOnce(
        hub([
          camera({
            state: 'error',
            pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
          }),
        ]),
      );
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });

    const receipt = await resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(receipt).toContain('still shows it as “Not responding”');
    expect(receipt).not.toContain('it is watching again');
  });

  it('says so when the deployment records nothing, however healthy the camera is', async () => {
    mocks.loadCameraHub
      .mockResolvedValueOnce(hub([camera({ state: 'paused' })]))
      .mockResolvedValueOnce({ ...hub([camera()]), inferenceDisabled: true });
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });

    const receipt = await resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(receipt).toContain('Camera analysis is switched off for this deployment');
    expect(receipt).not.toContain('it is watching again');
  });

  it('explains missing facility authorization after a resume without promising reading', async () => {
    mocks.loadCameraHub
      .mockResolvedValueOnce(hub([camera({ state: 'paused' })]))
      .mockResolvedValueOnce({
        ...hub([camera()]),
        inferenceDisabled: true,
        inferenceDisabledReason: 'workspace_not_authorized',
      });
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });
    const receipt = await resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM });
    expect(receipt).toContain('facility approves sending camera clips to Google Gemini');
    expect(receipt).toContain('Ask ProcureMate to switch it on.');
    expect(receipt).not.toContain('it is watching again');
  });

  it('still reports the resume when the camera cannot be read back afterwards', async () => {
    mocks.loadCameraHub
      .mockResolvedValueOnce(hub([camera({ state: 'paused' })]))
      .mockRejectedValueOnce(new Error('Camera status could not be loaded'));
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'active',
      label: 'Pantry 1',
    });

    // The write succeeded; a failed read must not turn that into an error the
    // user reads as "nothing happened".
    await expect(resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM })).resolves.toBe(
      '✓ Resumed monitoring on Pantry 1.',
    );
  });

  it('warns a workspace that applies detections automatically that counts can move unseen', async () => {
    // This is the only card in the cluster that re-arms a machine's ability to
    // write counts. "Confirming this changes no count by itself" reads as
    // "nothing moves" unless the rest of the sentence is there.
    autoApplySetting = { value: true };

    const proposal = proposalOf(await resumeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.display.consequence).toContain(
      'applies confident detections automatically, so counts can move from what this camera sees next without anyone reviewing the evidence',
    );
  });

  it('leaves that warning off where every detection still goes to review', async () => {
    const proposal = proposalOf(await resumeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.display.consequence).not.toContain('automatically');
    expect(proposal.display.consequence).toContain('changes no count by itself');
  });

  it('does not claim a resume the row does not show', async () => {
    mocks.setCameraMonitoring.mockResolvedValue({
      id: PANTRY_CAM,
      status: 'paused',
      label: 'Pantry 1',
    });

    await expect(resumeCamera.confirm(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      'monitoring did not resume',
    );
  });

  it('refuses a camera whose notice is not confirmed, pointing at the Cameras page', async () => {
    cameraNotice = { ...CURRENT_NOTICE, frame_egress_consent_version: null };
    const error = await resumeCamera.build(ctx, { cameraId: PANTRY_CAM }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect(error).toMatchObject({ category: 'invalid input' });
    expect((error as ToolError).detail).toContain('opens Cameras and presses Resume monitoring');
    expect(mocks.setCameraMonitoring).not.toHaveBeenCalled();
  });

  it('says the same when the notice lapses between the card and the confirm', async () => {
    mocks.setCameraMonitoring.mockRejectedValue(new ClipConsentRequiredError());
    const error = await resumeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ category: 'invalid input' });
    expect((error as ToolError).detail).toContain(
      "Pantry 1 can't watch until its camera notice is confirmed",
    );
  });

  it('relays the database’s own refusal, with its category', async () => {
    mocks.setCameraMonitoring.mockRejectedValue(
      new Error('forbidden: camera helper is not paired to this organization'),
    );

    const error = await resumeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolError);
    expect(error).toMatchObject({
      category: 'permission denied',
      detail: 'camera helper is not paired to this organization',
    });
  });

  it('turns the frame-egress refusal into something a facility manager can act on', async () => {
    mocks.setCameraMonitoring.mockRejectedValue(
      new Error('forbidden: hosted frame processing must be acknowledged before resume'),
    );

    const error = await resumeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).detail).toBe(
      'Pantry 1 has not finished setup — finish it on the Cameras page before resuming',
    );
  });

  it('turns the RPC’s internal "not found in org" into the grounding sentence', async () => {
    mocks.setCameraMonitoring.mockRejectedValue(new Error('forbidden: camera not found in org'));

    const error = await resumeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      category: 'not found',
      detail: 'that camera is no longer there — list-cameras shows the ones that are',
    });
  });
});

describe('remove-camera', () => {
  it('preserves history and explains how used cameras can be restored', async () => {
    const proposal = proposalOf(await removeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.kind).toBe('camera.remove');
    expect(proposal.display.title).toBe('Remove Pantry 1');
    expect(rowValue(proposal.display.rows, 'Room')).toBe('Pantry');
    expect(rowValue(proposal.display.rows, 'Waiting for review')).toBe('2 detections');
    const consequence = proposal.display.consequence ?? '';
    expect(consequence).toContain('detection history, saved images and pending reviews are kept');
    expect(consequence).toContain('stay hidden until you restore them');
    expect(consequence).toContain('inventory counts stay unchanged');
    expect(consequence).toContain('network scan');
    expect(consequence).not.toContain('cannot be undone');
    expect(mocks.deleteCamera).not.toHaveBeenCalled();
  });

  it('does not promise rediscovery for a camera the runtime cannot find again', async () => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([camera({ connectionType: 'webcam', rediscoverable: false, pendingReviewCount: 0 })]),
    );

    const proposal = proposalOf(await removeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(proposal.display.consequence).not.toContain('network scan');
    expect(rowValue(proposal.display.rows, 'Waiting for review')).toBeUndefined();
  });

  it.each(['webcam', 'phone'] as const)(
    'promises a %s camera no restore and no monitoring to stop, since neither is true',
    async (connectionType) => {
      mocks.loadCameraHub.mockResolvedValue(
        hub([camera({ connectionType, state: 'error', rediscoverable: false })]),
      );
      mocks.deleteCamera.mockResolvedValue({
        disposition: 'removed',
        imagesRemoved: 0,
        imagesLeftBehind: false,
      });

      const proposal = proposalOf(await removeCamera.build(ctx, { cameraId: PANTRY_CAM }));
      const consequence = proposal.display.consequence ?? '';
      expect(consequence).toContain('Webcam and phone cameras can’t be restored');
      expect(consequence).not.toMatch(/monitoring stops|until you restore/i);

      const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });
      expect(receipt).toBe(
        '✓ Removed Pantry 1. Its history, saved images and pending reviews are kept. Counts are unchanged.',
      );
    },
  );

  it('names the other cameras in the room, so the numbered one being removed is unmistakable', async () => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([camera(), camera({ id: SECOND_CAM, label: 'Pantry 2' })]),
    );

    const proposal = proposalOf(await removeCamera.build(ctx, { cameraId: PANTRY_CAM }));

    expect(rowValue(proposal.display.rows, 'Also in this room')).toBe('Pantry 2');
  });

  it('leaves that row off when the camera is the room’s only one', async () => {
    mocks.loadCameraHub.mockResolvedValue(
      hub([
        camera(),
        camera({ id: DESK_CAM, label: 'Front Desk', room: { id: 'other', name: 'Front Desk' } }),
      ]),
    );

    const proposal = proposalOf(await removeCamera.build(ctx, { cameraId: DESK_CAM }));

    expect(rowValue(proposal.display.rows, 'Also in this room')).toBeUndefined();
  });

  it('reports retained history and the explicit restore path for a removed camera', async () => {
    mocks.deleteCamera.mockResolvedValue({
      disposition: 'removed',
      imagesRemoved: 0,
      imagesLeftBehind: false,
    });
    const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });
    expect(receipt).toContain('history, saved images and pending reviews are kept');
    expect(receipt).toContain('Restore it from Removed and dismissed cameras');
    expect(receipt).not.toContain('deleted');
  });

  it('deletes through the shared seam and reports the frames it actually swept', async () => {
    mocks.deleteCamera.mockResolvedValue({
      disposition: 'deleted',
      imagesRemoved: 14,
      imagesLeftBehind: false,
    });

    const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(mocks.deleteCamera).toHaveBeenCalledWith(sb, session, PANTRY_CAM);
    expect(receipt).toBe(
      '✓ Removed Pantry 1. It had no detection history. Removed 14 unused frames. Counts already applied are unchanged.',
    );
  });

  it('says plainly when there were no stored frames to delete', async () => {
    mocks.deleteCamera.mockResolvedValue({
      disposition: 'deleted',
      imagesRemoved: 0,
      imagesLeftBehind: false,
    });

    const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(receipt).toContain('no detection history or stored frames');
  });

  it('corrects itself when the frames could not be deleted, rather than promising they were', async () => {
    mocks.deleteCamera.mockResolvedValue({
      disposition: 'deleted',
      imagesRemoved: 0,
      imagesLeftBehind: true,
    });

    const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(receipt).toContain('its unused frames could not be removed from storage');
  });

  it('does not call a partial sweep complete when only some frames could be removed', async () => {
    // The number is quoted to the user. A camera with more frames than one
    // removal pages through leaves the rest in the bucket with no row pointing
    // at them; saying "are deleted" would be a written promise that they are not.
    mocks.deleteCamera.mockResolvedValue({
      disposition: 'deleted',
      imagesRemoved: 20_000,
      imagesLeftBehind: true,
    });

    const receipt = await removeCamera.confirm(ctx, { cameraId: PANTRY_CAM });

    expect(receipt).toContain('20000 unused frames');
    expect(receipt).toContain('some frames remain in storage');
  });

  it('relays the mid-detection conflict the RPC raises', async () => {
    mocks.deleteCamera.mockRejectedValue(
      new Error('conflict: this camera is in the middle of a detection — try again in a minute'),
    );

    const error = await removeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      category: 'invalid input',
      detail: 'this camera is in the middle of a detection — try again in a minute',
    });
  });

  it('turns the RPC’s bare "not found: camera" into the grounding sentence', async () => {
    mocks.deleteCamera.mockRejectedValue(new Error('not found: camera'));

    const error = await removeCamera
      .confirm(ctx, { cameraId: PANTRY_CAM })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      category: 'not found',
      detail: 'that camera is no longer there — list-cameras shows the ones that are',
    });
  });

  it('stops at confirm when the camera is already gone, before any write', async () => {
    mocks.loadCameraHub.mockResolvedValue(hub([]));

    await expect(removeCamera.confirm(ctx, { cameraId: PANTRY_CAM })).rejects.toThrow(
      'No such camera',
    );
    expect(mocks.deleteCamera).not.toHaveBeenCalled();
  });
});
