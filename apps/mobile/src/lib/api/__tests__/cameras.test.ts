import type { MobileCameraStatus, MobileHelperLine } from '@procuremate/shared-types';
import type { z } from 'zod';

import type { ApiClient } from '../client';
import { loadCameraStatus, mobileCameraStatusSchema } from '../cameras';

const SUPPLY_CAMERA_ID = '66666666-6666-4666-8666-666666666666';
const HALL_CAMERA_ID = '77777777-7777-4777-8777-777777777777';
const SUPPLY_ROOM_ID = '44444444-4444-4444-8444-444444444444';

const helper: MobileHelperLine = {
  state: 'online',
  tone: 'is-pos',
  label: 'Online',
  title: 'Camera runtime is online',
  description: '2 of 2 cameras are actively watching.',
  version: '0.2.0',
  lastSeenAt: '2026-09-02T11:59:30.000Z',
};

const status: MobileCameraStatus = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  helper,
  cameras: [
    {
      id: SUPPLY_CAMERA_ID,
      label: 'Supply shelf',
      roomId: SUPPLY_ROOM_ID,
      roomName: 'Supply',
      state: 'monitoring',
      pill: { label: 'Watching · last event 2m ago', tone: 'is-pos' },
      lastSeenAt: '2026-09-02T11:59:00.000Z',
      latestEventAt: '2026-09-02T11:58:00.000Z',
      pendingReviewCount: 2,
      unrecognizedCount: 0,
      lastError: null,
    },
    {
      id: HALL_CAMERA_ID,
      label: 'Back hall',
      roomId: null,
      roomName: null,
      state: 'connected',
      // The bare neutral pill: watching, nothing seen yet.
      pill: { label: 'Watching · no events yet', tone: null },
      lastSeenAt: '2026-09-02T11:59:00.000Z',
      latestEventAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
    },
  ],
  coverage: { watching: 2, attention: 0, total: 2 },
  totalPendingReviews: 2,
  inferenceDisabled: false,
};

/** Parses the payload through whatever schema the adapter hands it, exactly as the real client does. */
function clientFor(payload: unknown) {
  return {
    get: jest.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(payload)),
  } as unknown as Pick<ApiClient, 'get'> & { get: jest.Mock };
}

describe('loadCameraStatus', () => {
  it('reads the status from its fixed route and passes the signal through', async () => {
    const get = jest.fn().mockResolvedValue(status);
    const signal = new AbortController().signal;

    await expect(loadCameraStatus({ client: { get }, signal })).resolves.toEqual(status);
    expect(get).toHaveBeenCalledWith('/api/mobile/cameras', mobileCameraStatusSchema, { signal });
  });

  it('parses the exact status contract, keeping the server order', async () => {
    const client = clientFor(status);

    await expect(loadCameraStatus({ client })).resolves.toEqual(status);
    expect(client.get).toHaveBeenCalledWith('/api/mobile/cameras', mobileCameraStatusSchema, {
      signal: undefined,
    });
  });

  it('accepts a withheld runtime line and the inference switch', async () => {
    await expect(
      loadCameraStatus({ client: clientFor({ ...status, helper: null, inferenceDisabled: true }) }),
    ).resolves.toEqual({ ...status, helper: null, inferenceDisabled: true });
  });

  it('accepts remote login guidance through the existing strict camera fields', async () => {
    const loginNeeded: MobileCameraStatus = {
      ...status,
      cameras: [
        {
          ...status.cameras[0]!,
          state: 'error',
          pill: { label: 'Login needed', tone: 'is-warn' },
          lastError: 'The camera refused its saved login. Open Camera setup to update it.',
        },
      ],
      coverage: { watching: 0, attention: 1, total: 1 },
    };
    await expect(loadCameraStatus({ client: clientFor(loginNeeded) })).resolves.toEqual(
      loginNeeded,
    );
    await expect(
      loadCameraStatus({
        client: clientFor({
          ...loginNeeded,
          cameras: [{ ...loginNeeded.cameras[0], lastCaptureFailureReason: 'login_rejected' }],
        }),
      }),
    ).rejects.toThrow();
  });

  it('accepts every helper state and tone the web hub can report', async () => {
    for (const state of ['not_installed', 'offline', 'update_required', 'revoked'] as const) {
      await expect(
        loadCameraStatus({
          client: clientFor({ ...status, helper: { ...helper, state, version: null } }),
        }),
      ).resolves.toMatchObject({ helper: { state } });
    }
    for (const tone of ['is-aqua', 'is-warn'] as const) {
      await expect(
        loadCameraStatus({ client: clientFor({ ...status, helper: { ...helper, tone } }) }),
      ).resolves.toMatchObject({ helper: { tone } });
    }
  });

  it.each([
    ['an unknown camera state', { ...status.cameras[0], state: 'streaming' }],
    [
      'an unknown pill tone',
      { ...status.cameras[0], pill: { label: 'Watching', tone: 'is-pink' } },
    ],
    [
      'a pill-level extra field',
      { ...status.cameras[0], pill: { ...status.cameras[0]?.pill, showsLastEvent: true } },
    ],
    // The one thing this screen exists to never show.
    ['a network address riding along', { ...status.cameras[0], address: '192.168.1.20' }],
    ['a connection type riding along', { ...status.cameras[0], connectionType: 'rtsp' }],
    ['a hardware identity riding along', { ...status.cameras[0], identity: 'Reolink E1 Pro' }],
    ['a malformed camera id', { ...status.cameras[0], id: 'camera-1' }],
    ['a last-seen stamp that is not a datetime', { ...status.cameras[0], lastSeenAt: 'yesterday' }],
    ['a negative review count', { ...status.cameras[0], pendingReviewCount: -1 }],
  ])('rejects %s instead of guessing', async (_label, camera) => {
    await expect(
      loadCameraStatus({ client: clientFor({ ...status, cameras: [camera] }) }),
    ).rejects.toThrow();
  });

  it.each([
    ['an unknown helper state', { ...helper, state: 'paired' }],
    ['an unknown helper tone', { ...helper, tone: 'is-err' }],
    ['a missing helper tone', { ...helper, tone: undefined }],
    ['a helper-level extra field', { ...helper, agentId: 'agent-1' }],
    ['an empty helper title', { ...helper, title: '' }],
  ])('rejects %s on the runtime line', async (_label, line) => {
    await expect(
      loadCameraStatus({ client: clientFor({ ...status, helper: line }) }),
    ).rejects.toThrow();
  });

  it('rejects a status without the inference switch, and status- or coverage-level extras', async () => {
    const withoutSwitch: Partial<MobileCameraStatus> = { ...status };
    delete withoutSwitch.inferenceDisabled;
    await expect(loadCameraStatus({ client: clientFor(withoutSwitch) })).rejects.toThrow();
    await expect(
      loadCameraStatus({ client: clientFor({ ...status, helpers: [] }) }),
    ).rejects.toThrow();
    await expect(
      loadCameraStatus({
        client: clientFor({ ...status, coverage: { ...status.coverage, paused: 1 } }),
      }),
    ).rejects.toThrow();
  });
});
