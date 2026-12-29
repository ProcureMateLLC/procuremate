import { describe, expect, it } from 'vitest';
import {
  CAMERA_STALE_AFTER_MS,
  HELPER_SILENT_AFTER_MS,
  assessOfflineRisk,
  cameraReportingSince,
  expectedToReport,
  isCameraStale,
  type OfflineAlertInput,
} from '../offline-alerts';

const NOW = new Date('2026-08-09T12:00:00.000Z');
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString();

function input(overrides: Partial<OfflineAlertInput> = {}): OfflineAlertInput {
  return {
    now: NOW,
    agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(1) }],
    cameras: [
      {
        id: 'cam-1',
        label: 'Supply shelf',
        status: 'active',
        connectionType: 'rtsp',
        agentRef: 'agent-1',
        lastSeenAt: minutesAgo(2),
      },
    ],
    ...overrides,
  };
}

describe('assessOfflineRisk', () => {
  it('reports all clear while the helper is beating and cameras are fresh', () => {
    const risk = assessOfflineRisk(input());
    expect(risk).toMatchObject({
      helpersOffline: 0,
      monitoringStopped: false,
    });
    expect(risk.camerasOffline).toEqual([]);
  });

  it('flags a helper that has gone silent past the tolerance window', () => {
    const risk = assessOfflineRisk(
      input({ agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(20) }] }),
    );
    expect(risk.helpersOffline).toBe(1);
    expect(risk.monitoringStopped).toBe(true);
  });

  it('ignores a replaced helper while the new owner and its active camera are fresh', () => {
    const risk = assessOfflineRisk(
      input({
        agents: [
          { id: 'replaced-agent', status: 'online', lastHeartbeatAt: minutesAgo(45) },
          { id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(1) },
        ],
      }),
    );
    expect(risk).toEqual({ helpersOffline: 0, camerasOffline: [], monitoringStopped: false });
  });

  it('ignores a silent paired helper when no cameras remain', () => {
    const risk = assessOfflineRisk(
      input({
        agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(45) }],
        cameras: [],
      }),
    );
    expect(risk.helpersOffline).toBe(0);
    expect(risk.monitoringStopped).toBe(false);
  });

  it.each([null, 'other-agent'])(
    'ignores a silent helper that does not own the active camera (%s)',
    (agentRef) => {
      const risk = assessOfflineRisk(
        input({
          agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(45) }],
          cameras: [
            {
              id: 'cam-1',
              label: 'Supply shelf',
              status: 'active',
              connectionType: 'rtsp',
              agentRef,
              lastSeenAt: minutesAgo(2),
            },
          ],
        }),
      );
      expect(risk).toEqual({ helpersOffline: 0, camerasOffline: [], monitoringStopped: false });
    },
  );

  it('ignores a silent helper whose only camera is paused', () => {
    const risk = assessOfflineRisk(
      input({
        agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(45) }],
        cameras: [
          {
            id: 'cam-1',
            label: 'Paused shelf',
            status: 'paused',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: minutesAgo(90),
          },
        ],
      }),
    );
    expect(risk).toEqual({ helpersOffline: 0, camerasOffline: [], monitoringStopped: false });
  });

  it.each(['webcam', 'phone'])('ignores a silent helper owning only a retired %s', (type) => {
    const risk = assessOfflineRisk(
      input({
        agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(45) }],
        cameras: [
          {
            id: 'cam-1',
            label: 'Retired camera',
            status: 'active',
            connectionType: type,
            agentRef: 'agent-1',
            lastSeenAt: minutesAgo(90),
          },
        ],
      }),
    );
    expect(risk).toEqual({ helpersOffline: 0, camerasOffline: [], monitoringStopped: false });
  });

  it.each([null, 'missing-agent'])(
    'still alerts for a stale camera without its helper (%s)',
    (agentRef) => {
      const risk = assessOfflineRisk(
        input({
          agents: [],
          cameras: [
            {
              id: 'cam-1',
              label: 'Supply shelf',
              status: 'active',
              connectionType: 'rtsp',
              agentRef,
              lastSeenAt: minutesAgo(90),
            },
          ],
        }),
      );
      expect(risk.helpersOffline).toBe(0);
      expect(risk.camerasOffline).toEqual([
        { id: 'cam-1', label: 'Supply shelf', lastSeenAt: minutesAgo(90) },
      ]);
      expect(risk.monitoringStopped).toBe(true);
    },
  );

  it('tolerates a brief gap so a helper restart does not page anyone', () => {
    // The UI flips to "offline" after 3 minutes, which is right for a screen but
    // far too twitchy for an email. Alerting waits longer on purpose.
    const risk = assessOfflineRisk(
      input({ agents: [{ id: 'agent-1', status: 'online', lastHeartbeatAt: minutesAgo(5) }] }),
    );
    expect(risk.helpersOffline).toBe(0);
    expect(HELPER_SILENT_AFTER_MS).toBeGreaterThan(3 * 60_000);
  });

  it('counts a never-connected camera as offline instead of skipping it', () => {
    // A plain `<` comparison drops NULLs, which would silently exclude cameras that
    // never reported at all — exactly the ones most likely to be misconfigured.
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: 'Dock',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: null,
          },
        ],
      }),
    );
    expect(risk.camerasOffline).toEqual([{ id: 'cam-1', label: 'Dock', lastSeenAt: null }]);
  });

  it('ignores cameras that are not actively monitoring', () => {
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: 'Paused',
            status: 'paused',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: minutesAgo(600),
          },
          {
            id: 'cam-2',
            label: 'Discovered',
            status: 'discovered',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: null,
          },
        ],
      }),
    );
    expect(risk.camerasOffline).toEqual([]);
    expect(risk.monitoringStopped).toBe(false);
  });

  it('never calls a retired browser camera offline, however stale it is', () => {
    // Browser capture was retired: nothing refreshes a webcam's or phone's last-seen
    // time, and the Cameras page shows it as Retired, not as stopped reporting.
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: 'Webcam',
            status: 'active',
            connectionType: 'webcam',
            agentRef: 'agent-1',
            lastSeenAt: minutesAgo(600),
          },
          {
            id: 'cam-2',
            label: 'Phone',
            status: 'active',
            connectionType: 'phone',
            agentRef: 'agent-1',
            lastSeenAt: null,
          },
        ],
      }),
    );
    expect(risk.camerasOffline).toEqual([]);
    expect(risk.monitoringStopped).toBe(false);
  });

  it('falls back to a camera label when the row never got a real name', () => {
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: null,
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: null,
          },
        ],
      }),
    );
    expect(risk.camerasOffline[0]?.label).toBe('Camera');
  });

  it('treats a stale camera as offline even while its helper is healthy', () => {
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: 'Supply shelf',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            lastSeenAt: minutesAgo(90),
          },
        ],
      }),
    );
    expect(risk.camerasOffline).toHaveLength(1);
    expect(risk.helpersOffline).toBe(0);
    expect(risk.monitoringStopped).toBe(true);
    expect(CAMERA_STALE_AFTER_MS).toBeGreaterThanOrEqual(60 * 60_000);
  });

  it('says nothing is stopped for an org that has no cameras at all', () => {
    const risk = assessOfflineRisk(input({ agents: [], cameras: [] }));
    expect(risk.monitoringStopped).toBe(false);
    expect(risk.helpersOffline).toBe(0);
  });

  it('does not call an abandoned pairing attempt an outage', () => {
    // An `unpaired`/`expired` row is a setup someone walked away from. Treating it as
    // a stopped site emailed those orgs every 15 minutes about something that never
    // started — which is exactly what the doc above promises will not happen.
    for (const status of ['unpaired', 'expired']) {
      const risk = assessOfflineRisk(
        input({ agents: [{ id: 'agent-1', status, lastHeartbeatAt: minutesAgo(45) }] }),
      );
      expect(risk.helpersOffline).toBe(0);
      expect(risk.monitoringStopped).toBe(false);
    }
  });

  it('does not alert on a claimed helper that has never once reported', () => {
    const risk = assessOfflineRisk(
      input({ agents: [{ id: 'agent-1', status: 'offline', lastHeartbeatAt: null }] }),
    );
    expect(risk.monitoringStopped).toBe(false);
  });

  it('still alerts on a paired helper that reported and then went quiet', () => {
    // The silent paired Helper must still own an active camera to represent an outage.
    const risk = assessOfflineRisk(
      input({
        agents: [{ id: 'agent-1', status: 'offline', lastHeartbeatAt: minutesAgo(45) }],
      }),
    );
    expect(risk.helpersOffline).toBe(1);
    expect(risk.monitoringStopped).toBe(true);
  });
});

it.each([true, undefined, false])(
  'only expects confirmed cameras to report: %s',
  (clipConsentCurrent) => {
    const original = input();
    const risk = assessOfflineRisk({
      ...original,
      agents: original.agents.map((agent) => ({ ...agent, lastHeartbeatAt: minutesAgo(90) })),
      cameras: original.cameras.map((camera) => ({
        ...camera,
        lastSeenAt: minutesAgo(90),
        clipConsentCurrent,
      })),
    });
    expect(risk.monitoringStopped).toBe(clipConsentCurrent !== false);
    expect(risk.helpersOffline).toBe(clipConsentCurrent === false ? 0 : 1);
    expect(risk.camerasOffline).toHaveLength(clipConsentCurrent === false ? 0 : 1);
  },
);
it.each([
  ['active', 'rtsp', false, false],
  ['active', 'rtsp', true, true],
  ['paused', 'rtsp', true, false],
  ['active', 'webcam', true, false],
  ['active', 'phone', true, false],
] as const)(
  'expectedToReport(%s,%s,%s)',
  (status, connectionType, clipConsentCurrent, expected) => {
    expect(expectedToReport({ status, connectionType, clipConsentCurrent })).toBe(expected);
  },
);

describe('a fresh start gives a camera the whole staleness window', () => {
  // A camera held for its clip OK (or paused) for days keeps an old last_seen_at.
  // Turning it back on must not send a "camera offline" email before the Helper
  // has had the full window to pick it up and report a frame.
  const stale = { lastSeenAt: minutesAgo(3 * 24 * 60), connectionType: 'rtsp' };

  it.each([
    ['its clip OK was just recorded', { clipConsentAt: minutesAgo(20) }],
    ['its monitoring was just resumed', { monitoringResumedAt: minutesAgo(20) }],
  ])('stays quiet when %s', (_why, start) => {
    expect(isCameraStale({ ...stale, ...start }, NOW)).toBe(false);
    const risk = assessOfflineRisk(
      input({
        cameras: [
          {
            id: 'cam-1',
            label: 'Supply shelf',
            status: 'active',
            connectionType: 'rtsp',
            agentRef: 'agent-1',
            clipConsentCurrent: true,
            lastSeenAt: stale.lastSeenAt,
            ...start,
          },
        ],
      }),
    );
    expect(risk.camerasOffline).toEqual([]);
    expect(risk.monitoringStopped).toBe(false);
  });

  it('alerts once the window has passed since that start without a frame', () => {
    expect(isCameraStale({ ...stale, clipConsentAt: minutesAgo(61) }, NOW)).toBe(true);
    expect(isCameraStale({ ...stale, monitoringResumedAt: minutesAgo(61) }, NOW)).toBe(true);
    expect(
      isCameraStale(
        { lastSeenAt: null, connectionType: 'rtsp', clipConsentAt: minutesAgo(61) },
        NOW,
      ),
    ).toBe(true);
  });

  it('keeps a never-connected camera quiet only inside the window after its start', () => {
    expect(
      isCameraStale(
        { lastSeenAt: null, connectionType: 'rtsp', clipConsentAt: minutesAgo(5) },
        NOW,
      ),
    ).toBe(false);
    expect(isCameraStale({ lastSeenAt: null, connectionType: 'rtsp' }, NOW)).toBe(true);
  });

  it('ignores a malformed start and a start on a non-network camera', () => {
    expect(isCameraStale({ ...stale, monitoringResumedAt: '' }, NOW)).toBe(true);
    expect(isCameraStale({ ...stale, clipConsentAt: 'not a time' }, NOW)).toBe(true);
    expect(
      isCameraStale({ ...stale, connectionType: 'webcam', clipConsentAt: minutesAgo(5) }, NOW),
    ).toBe(true);
  });

  it('measures from the newest of the frame and the starts', () => {
    expect(
      cameraReportingSince({
        connectionType: 'rtsp',
        lastSeenAt: minutesAgo(30),
        clipConsentAt: minutesAgo(90),
        monitoringResumedAt: minutesAgo(10),
      }),
    ).toBe(minutesAgo(10));
  });
});
