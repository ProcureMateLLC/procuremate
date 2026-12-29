import { describe, expect, it } from 'vitest';
import {
  assessCameraHealth,
  orgsNeedingBillingCheck,
  GEMINI_COST_BASIS,
  type CameraHealthInput,
  type CameraHealthSignal,
} from '../camera-health-signals';

const now = new Date('2026-10-20T12:07:00.000Z');
const hour = (ago: number) => new Date(Date.UTC(2026, 9, 20, 12 - ago)).toISOString();
const input = (patch: Partial<CameraHealthInput> = {}): CameraHealthInput => ({
  now,
  organizationIds: new Set(['org-a']),
  cameraHours: [],
  agentHours: [],
  lifecycleEvents: [],
  agents: [],
  cameras: [{ id: 'camera-a', organizationId: 'org-a', lastSeenAt: hour(0) }],
  billing: { pausedOrgIds: new Set(), unknownOrgIds: new Set() },
  geminiDailyTotals: null,
  ...patch,
});
const camera = (counters: Record<string, number>, ago = 1) => ({
  organizationId: 'org-a',
  cameraId: 'camera-a',
  agentId: 'agent-a',
  hour: hour(ago),
  counters,
});
const agent = (counters: Record<string, number>, ago = 1) => ({
  organizationId: 'org-a',
  agentId: 'agent-a',
  hour: hour(ago),
  counters,
});
const signals = (data: CameraHealthInput, kind: CameraHealthSignal['kind']) =>
  assessCameraHealth(data).filter((signal) => signal.kind === kind);
const notReady = () => [2, 1].map((ago) => camera({ loss_frames_not_ready: 600 }, ago));

describe('camera health signals', () => {
  it('does not alert for an idle healthy camera', () => {
    expect(assessCameraHealth(input())).toEqual([]);
  });

  it.each([
    [5, 5, true],
    [4, 0, false],
    [5, 6, false],
    [20, 0, true],
  ])('read failures: %i failures and %i successful reads -> %s', (failed, reads, fires) => {
    const rows = [
      camera({ question_read_failed: failed, question_read_failed_http_4xx: failed, reads }),
    ];
    expect(signals(input({ cameraHours: rows }), 'reads_failing')).toHaveLength(fires ? 1 : 0);
  });

  it('uses the aggregate read-failure count once, not its HTTP subtype again', () => {
    const [signal] = signals(
      input({
        cameraHours: [
          camera({
            question_read_failed: 5,
            question_read_failed_http_4xx: 5,
            reads: 5,
          }),
        ],
      }),
      'reads_failing',
    );
    expect(signal?.numbers).toMatchObject({ failed: 5, reads: 5 });
  });

  it('uses the last three complete hours for read failures', () => {
    expect(
      signals(input({ cameraHours: [camera({ question_read_failed: 5 }, 3)] }), 'reads_failing'),
    ).toHaveLength(1);
    for (const ago of [0, 4]) {
      expect(
        signals(
          input({ cameraHours: [camera({ question_read_failed: 20 }, ago)] }),
          'reads_failing',
        ),
      ).toEqual([]);
    }
  });

  it.each([
    [9, false],
    [10, true],
    [20, true],
  ])('old Helper fallback: %i failed reads', (failed, fires) => {
    expect(
      signals(
        input({
          agentHours: [
            agent({ question_read_failed: failed, question_read_failed_http_4xx: failed }),
          ],
        }),
        'reads_failing',
      ),
    ).toHaveLength(fires ? 1 : 0);
  });

  it('suppresses agent fallback only for camera rows in the same tenant, agent and rule window', () => {
    const base = input({ agentHours: [agent({ question_read_failed: 10 })] });
    expect(signals({ ...base, cameraHours: [camera({ frames: 1 })] }, 'reads_failing')).toEqual([]);
    for (const row of [
      camera({ frames: 1 }, 0),
      camera({ frames: 1 }, 4),
      { ...camera({ frames: 1 }), agentId: 'another-agent' },
    ]) {
      expect(signals({ ...base, cameraHours: [row] }, 'reads_failing')).toHaveLength(1);
    }
  });

  it('requires both consecutive complete hours of not-ready frames and zero processed frames', () => {
    const base = input({
      cameraHours: notReady(),
      agentHours: [agent({ heartbeats: 10, not_ready_heartbeats: 9 })],
    });
    const [signal] = signals(base, 'recognition_not_ready');
    expect(signal?.numbers).toMatchObject({ heartbeats: 10, not_ready_heartbeats: 9 });
    expect(orgsNeedingBillingCheck(base)).toEqual(['org-a']);
    for (const rows of [
      notReady().slice(1),
      [camera({ loss_frames_not_ready: 599 }, 2), notReady()[1]!],
      [camera({ loss_frames_not_ready: 600, frames: 1 }, 2), notReady()[1]!],
    ]) {
      expect(signals(input({ cameraHours: rows }), 'recognition_not_ready')).toEqual([]);
    }
  });

  it('checks billing for read-failure or not-ready candidates and deduplicates organizations', () => {
    expect(
      orgsNeedingBillingCheck(input({ cameraHours: [camera({ question_read_failed: 20 })] })),
    ).toEqual(['org-a']);
    expect(
      orgsNeedingBillingCheck(input({ cameraHours: [camera({ question_read_failed: 4 })] })),
    ).toEqual([]);
    expect(
      orgsNeedingBillingCheck(
        input({
          cameraHours: notReady(),
          agentHours: [2, 1].map((ago) => ({
            ...agent({ loss_frames_not_ready: 600, question_read_failed: 10 }, ago),
            agentId: 'agent-b',
          })),
        }),
      ),
    ).toEqual(['org-a']);
  });

  it.each(['camera', 'legacy agent'])(
    'downgrades %s read failures only when billing is confirmed paused',
    (source) => {
      const data = input({
        ...(source === 'camera'
          ? { cameraHours: [camera({ question_read_failed: 10 })] }
          : { agentHours: [agent({ question_read_failed: 10 })] }),
        billing: { pausedOrgIds: new Set(['org-a']), unknownOrgIds: new Set() },
      });
      expect(orgsNeedingBillingCheck(data)).toEqual(['org-a']);
      expect(signals(data, 'reads_failing')).toEqual([]);
      const paused = signals(data, 'reads_paused_billing');
      expect(paused).toHaveLength(1);
      expect(paused[0]).toMatchObject({
        severity: 'watch',
        organizationId: 'org-a',
        numbers: { window_hours: 3, failed: 10 },
      });
      expect(assessCameraHealth({ ...data, cameraHours: [], agentHours: [] })).toEqual([]);
    },
  );

  it.each(['camera', 'legacy agent'])(
    'retains a %s read-failure stop when billing cannot be established',
    (source) => {
      const data = input({
        ...(source === 'camera'
          ? { cameraHours: [camera({ question_read_failed: 10 })] }
          : { agentHours: [agent({ question_read_failed: 10 })] }),
        billing: { pausedOrgIds: new Set(), unknownOrgIds: new Set(['org-a']) },
      });
      expect(signals(data, 'reads_paused_billing')).toEqual([]);
      const stops = signals(data, 'reads_failing');
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({
        severity: 'stop',
        numbers: { failed: 10, billing_state_unknown: 1 },
      });
    },
  );

  it('downgrades only sustained not-ready candidates for known billing pauses', () => {
    const data = input({
      cameraHours: notReady(),
      billing: { pausedOrgIds: new Set(['org-a']), unknownOrgIds: new Set() },
    });
    expect(signals(data, 'recognition_not_ready')).toEqual([]);
    expect(signals(data, 'recognition_paused_billing')[0]?.severity).toBe('watch');
    expect(assessCameraHealth({ ...data, cameraHours: [] })).toEqual([]);
  });

  it('makes a workspace whose clip reading is off a watch line, never a stop alert', () => {
    // An unlisted workspace's Helper is told not to read, so it is not ready all hour.
    const data = input({
      cameraHours: notReady(),
      billing: { pausedOrgIds: new Set(['org-a']), unknownOrgIds: new Set() },
      clipReadingOffOrgIds: new Set(['org-a']),
    });
    expect(signals(data, 'recognition_not_ready')).toEqual([]);
    expect(signals(data, 'recognition_paused_billing')).toEqual([]);
    expect(signals(data, 'clip_reading_off')).toEqual([
      expect.objectContaining({ severity: 'watch', organizationId: 'org-a' }),
    ]);
    // Another workspace with the same frames still pages.
    expect(
      signals(
        { ...data, clipReadingOffOrgIds: new Set(['org-b']), billing: input({}).billing },
        'recognition_not_ready',
      )[0]?.severity,
    ).toBe('stop');
  });

  it('retains a stop and labels unknown billing state', () => {
    const [signal] = signals(
      input({
        cameraHours: notReady(),
        billing: { pausedOrgIds: new Set(), unknownOrgIds: new Set(['org-a']) },
      }),
      'recognition_not_ready',
    );
    expect(signal).toMatchObject({ severity: 'stop', numbers: { billing_state_unknown: 1 } });
  });

  it('supports the two-hour agent not-ready fallback', () => {
    const data = input({
      agentHours: [2, 1].map((ago) => agent({ loss_frames_not_ready: 600 }, ago)),
    });
    expect(signals(data, 'recognition_not_ready')).toHaveLength(1);
    expect(
      signals({ ...data, cameraHours: [camera({ frames: 1 })] }, 'recognition_not_ready'),
    ).toEqual([]);
  });

  const lifecycle = (kind: 'started' | 'stopped', previousExit: unknown, occurredAt = hour(1)) => ({
    organizationId: 'org-a',
    agentId: 'agent-a',
    kind,
    previousExit,
    occurredAt,
  });
  it('detects a reported gave-up exit only on a later successful start', () => {
    expect(
      signals(
        input({
          lifecycleEvents: [
            lifecycle('started', { kind: 'crash', gave_up: { kind: 'watchdog', at: hour(2) } }),
          ],
        }),
        'runtime_gave_up',
      ),
    ).toHaveLength(1);
    expect(
      signals(
        input({
          lifecycleEvents: [lifecycle('stopped', { gave_up: { kind: 'crash', at: hour(2) } })],
        }),
        'runtime_gave_up',
      ),
    ).toEqual([]);
    expect(
      signals(
        input({ lifecycleEvents: [lifecycle('started', { kind: 'clean', gave_up: null })] }),
        'runtime_gave_up',
      ),
    ).toEqual([]);
  });

  it.each([
    [2, false],
    [3, true],
  ])('runtime crash threshold: %i starts', (count, fires) => {
    expect(
      signals(
        input({
          lifecycleEvents: Array.from({ length: count }, (_, i) =>
            lifecycle('started', { kind: 'crash' }, hour(i + 1)),
          ),
        }),
        'runtime_gave_up',
      ),
    ).toHaveLength(fires ? 1 : 0);
  });

  it('uses rolling 24h for lifecycle events including this hour, not future or old starts', () => {
    const exit = { gave_up: { kind: 'crash', at: hour(2) } };
    expect(
      signals(input({ lifecycleEvents: [lifecycle('started', exit, hour(0))] }), 'runtime_gave_up'),
    ).toHaveLength(1);
    for (const stamp of [hour(24), hour(-1)])
      expect(
        signals(input({ lifecycleEvents: [lifecycle('started', exit, stamp)] }), 'runtime_gave_up'),
      ).toEqual([]);
  });

  it.each([
    ['loss_results_parked_expired', 'results_lost', 'stop'],
    ['loss_results_rejected_4xx', 'results_refused', 'watch'],
    ['loss_results_parked_5xx', 'results_parked_5xx', 'watch'],
  ] as const)('%s is agent-only and starts at one', (key, kind, severity) => {
    expect(
      signals(
        input({ agentHours: [agent({ [key]: 1 })], cameraHours: [camera({ frames: 1 })] }),
        kind,
      )[0]?.severity,
    ).toBe(severity);
    expect(signals(input({ agentHours: [agent({ [key]: 0 })] }), kind)).toEqual([]);
    expect(signals(input({ cameraHours: [camera({ [key]: 1 })] }), kind)).toEqual([]);
  });

  it.each([
    [20, 16, true],
    [19, 19, false],
    [20, 15, false],
    [30, 29, true],
  ])('empty reads: %i reads / %i empty', (reads, empty, fires) => {
    expect(
      signals(
        input({ cameraHours: [camera({ reads, loss_empty_reply: empty })] }),
        'empty_reads_high',
      ),
    ).toHaveLength(fires ? 1 : 0);
  });

  it('retains the oldest of 24 complete hours at :07 and excludes current/older hours', () => {
    expect(
      signals(
        input({ cameraHours: [camera({ reads: 20, loss_empty_reply: 16 }, 24)] }),
        'empty_reads_high',
      ),
    ).toHaveLength(1);
    for (const ago of [0, 25])
      expect(
        signals(
          input({ cameraHours: [camera({ reads: 20, loss_empty_reply: 16 }, ago)] }),
          'empty_reads_high',
        ),
      ).toEqual([]);
  });

  it('requires eight fully monitored hours with no candidate or reach and includes diagnostic sums', () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      camera(
        {
          frames: 9000,
          windows_inside_palm: 2,
          windows_short_candidate: 3,
          windows_shallow_candidate: 4,
        },
        i + 1,
      ),
    );
    expect(
      signals(input({ cameraHours: rows }), 'frames_without_reaches')[0]?.numbers,
    ).toMatchObject({
      windows_inside_palm: 16,
      windows_short_candidate: 24,
      windows_shallow_candidate: 32,
    });
    const rejectedHours: Record<string, number>[] = [
      { frames: 8999 },
      { frames: 9000, windows_eligible_candidate: 1 },
      { frames: 9000, reaches_closed: 1 },
    ];
    for (const counters of rejectedHours) {
      expect(
        signals(
          input({ cameraHours: [camera(counters), ...rows.slice(1)] }),
          'frames_without_reaches',
        ),
      ).toEqual([]);
    }
    expect(signals(input({ cameraHours: rows.slice(1) }), 'frames_without_reaches')).toEqual([]);
  });

  it('does not combine queue counts in different hours to reach the threshold', () => {
    expect(
      signals(input({ cameraHours: [camera({ question_queue_full: 5 })] }), 'clip_queue_overflow'),
    ).toHaveLength(1);
    expect(
      signals(
        input({
          cameraHours: [camera({ question_queue_full: 4 }), camera({ question_queue_full: 4 }, 2)],
        }),
        'clip_queue_overflow',
      ),
    ).toEqual([]);
    expect(
      signals(input({ agentHours: [agent({ question_queue_full: 5 })] }), 'clip_queue_overflow'),
    ).toHaveLength(1);
    expect(
      signals(
        input({
          agentHours: [agent({ question_queue_full: 5 })],
          cameraHours: [camera({ frames: 1 })],
        }),
        'clip_queue_overflow',
      ),
    ).toEqual([]);
    expect(
      assessCameraHealth(
        input({ cameraHours: [camera({ loss_queue_full: 100, loss_discarded_on_reset: 100 })] }),
      ),
    ).toEqual([]);
  });

  it.each([
    [1799, 0, false],
    [1800, 6299, true],
    [1800, 6300, false],
  ])('frame rate: %i seconds / %i frames', (seconds, frames, fires) => {
    expect(
      signals(
        input({ cameraHours: [camera({ monitored_seconds: seconds, frames })] }),
        'low_frame_rate',
      ),
    ).toHaveLength(fires ? 1 : 0);
  });

  it('keeps lens signals watch-only and reports restart/cap context without inventing precision', () => {
    const data = input({
      cameraHours: [
        camera({
          loss_held_to_lens: 19,
          loss_held_to_lens_sent: 20,
          loss_held_to_lens_capped: 6,
          reaches_closed: 20,
          reads: 20,
          loss_empty_reply: 3,
        }),
      ],
    });
    expect(signals(data, 'toward_lens_capped')[0]).toMatchObject({
      severity: 'watch',
      numbers: { held: 19, sent: 20, capped: 6, reaches_closed: 20, reads: 20, empty_reply: 3 },
    });
    expect(signals(data, 'toward_lens_held')[0]).toMatchObject({
      severity: 'watch',
      numbers: { fallback_engaged: 1, held_share_permille: 555 },
    });
  });

  it.each([
    ['loss_held_to_lens', 'toward_lens_held'],
    ['loss_held_to_lens_capped', 'toward_lens_capped'],
  ] as const)('%s fires at one but not zero', (key, kind) => {
    expect(signals(input({ cameraHours: [camera({ [key]: 1 })] }), kind)).toHaveLength(1);
    expect(signals(input({ cameraHours: [camera({ [key]: 0 })] }), kind)).toEqual([]);
  });

  it('uses old-Helper lens fallback without camera-only counts', () => {
    const data = input({
      agentHours: [
        agent({ loss_held_to_lens: 1, loss_held_to_lens_capped: 3, loss_empty_reply: 2 }),
      ],
    });
    const [cap] = signals(data, 'toward_lens_capped');
    expect(cap).toMatchObject({ agentId: 'agent-a', numbers: { capped: 3, empty_reply: 2 } });
    expect(cap).not.toHaveProperty('cameraId');
    expect(cap?.numbers).not.toHaveProperty('reads');
    expect(signals(data, 'toward_lens_held')[0]?.numbers).not.toHaveProperty('held_share_permille');
    expect(
      signals(
        { ...data, cameraHours: [camera({ loss_held_to_lens_capped: 1 })] },
        'toward_lens_capped',
      ),
    ).toHaveLength(1);
  });

  it('finds missing telemetry only for a heartbeat in the last complete hour', () => {
    const paired = {
      id: 'agent-a',
      organizationId: 'org-a',
      lastHeartbeatAt: '2026-10-20T11:59:00Z',
    };
    const data = input({ agents: [paired] });
    expect(signals(data, 'telemetry_missing')).toHaveLength(1);
    expect(
      signals({ ...data, agentHours: [agent({ heartbeats: 0 })] }, 'telemetry_missing'),
    ).toHaveLength(1);
    expect(
      signals({ ...data, agentHours: [agent({ heartbeats: 1 })] }, 'telemetry_missing'),
    ).toEqual([]);
    for (const stamp of [hour(0), hour(2), null])
      expect(
        signals(input({ agents: [{ ...paired, lastHeartbeatAt: stamp }] }), 'telemetry_missing'),
      ).toEqual([]);
  });

  it.each([
    // The old $0.25 line paged every day at production's measured $0.76-1.88.
    [1_880_000, 0, false, false],
    [3_000_000, 0, false, false],
    [3_000_001, 0, true, false],
    [0, 1, false, true],
  ])('Gemini stop lines: %i micros / %i unpriced', (cost, unpriced, burn, unknown) => {
    const data = input({
      geminiDailyTotals: [
        { dayUtc: '2026-10-20', reads: 1, unpricedReads: unpriced, costMicros: cost },
      ],
    });
    expect(signals(data, 'gemini_daily_burn')).toHaveLength(burn ? 1 : 0);
    expect(signals(data, 'gemini_unpriced_reads')).toHaveLength(unknown ? 1 : 0);
    if (burn)
      expect(signals(data, 'gemini_daily_burn')[0]?.numbers).toMatchObject({
        cost_basis: GEMINI_COST_BASIS,
        active_cameras: 1,
        line_micros: 3_000_000,
      });
  });

  it('scales the daily burn line by active network cameras in live organizations', () => {
    const spend = (costMicros: number, cameras: CameraHealthInput['cameras']) =>
      signals(
        input({
          organizationIds: new Set(['org-a', 'org-b']),
          cameras,
          geminiDailyTotals: [{ dayUtc: '2026-10-20', reads: 1, unpricedReads: 0, costMicros }],
        }),
        'gemini_daily_burn',
      );
    const a = { id: 'camera-a', organizationId: 'org-a', lastSeenAt: null };
    const b = { id: 'camera-b', organizationId: 'org-b', lastSeenAt: null };
    expect(spend(6_000_000, [a, b])).toEqual([]);
    expect(spend(6_000_001, [a, b])[0]?.numbers).toMatchObject({
      active_cameras: 2,
      line_micros: 6_000_000,
    });
    // A repeated row or a camera of a deleted organization adds no headroom.
    expect(spend(3_000_001, [a, a])).toHaveLength(1);
    expect(spend(3_000_001, [a, { ...b, organizationId: 'org-deleted' }])).toHaveLength(1);
    // With no active camera, any spend above one camera's line still stops.
    expect(spend(3_000_000, [])).toEqual([]);
    expect(spend(3_000_001, [])[0]?.numbers).toMatchObject({
      active_cameras: 0,
      line_micros: 3_000_000,
    });
  });

  it('does not alert on yesterday spend or invent totals when not authorized', () => {
    expect(
      assessCameraHealth(
        input({
          geminiDailyTotals: [
            { dayUtc: '2026-10-19', reads: 1, unpricedReads: 1, costMicros: 999999 },
          ],
        }),
      ),
    ).toEqual([]);
    expect(assessCameraHealth(input({ geminiDailyTotals: null }))).toEqual([]);
    expect(GEMINI_COST_BASIS).toBe('metered_including_reasoning');
  });

  it('never mixes tenants or assesses deleted organizations or inactive cameras', () => {
    const other = { ...camera({ question_read_failed: 10 }), organizationId: 'org-b' };
    expect(
      assessCameraHealth(
        input({ organizationIds: new Set(['org-a', 'org-b']), cameraHours: [other] }),
      ),
    ).toEqual([]);
    expect(
      assessCameraHealth(
        input({ cameraHours: [camera({ question_read_failed: 10 })], cameras: [] }),
      ),
    ).toEqual([]);
    expect(
      assessCameraHealth(
        input({
          organizationIds: new Set(),
          cameraHours: notReady(),
          agentHours: [agent({ loss_results_parked_expired: 1 })],
          lifecycleEvents: [lifecycle('started', { gave_up: {} })],
        }),
      ),
    ).toEqual([]);
    const data = input({
      organizationIds: new Set(['org-a', 'org-b']),
      agentHours: [
        agent({ question_read_failed: 5 }),
        { ...agent({ question_read_failed: 5 }), organizationId: 'org-b' },
      ],
    });
    expect(signals(data, 'reads_failing')).toEqual([]);
  });

  it('combines a camera reported by multiple Helpers without inventing an owner', () => {
    const data = input({
      cameraHours: [
        camera({ question_read_failed: 3 }),
        { ...camera({ question_read_failed: 2 }), agentId: 'agent-b' },
      ],
    });
    const [signal] = signals(data, 'reads_failing');
    expect(signal).toMatchObject({ cameraId: 'camera-a', numbers: { failed: 5 } });
    expect(signal).not.toHaveProperty('agentId');
  });

  it('does not mistake paused-camera telemetry for an old Helper without camera counters', () => {
    const data = input({
      cameras: [],
      cameraHours: notReady(),
      agentHours: [2, 1].map((ago) =>
        agent(
          {
            loss_frames_not_ready: 600,
            question_read_failed: 10,
            question_queue_full: 5,
            loss_held_to_lens: 1,
            loss_held_to_lens_capped: 1,
            loss_results_parked_expired: 1,
            loss_results_rejected_4xx: 1,
          },
          ago,
        ),
      ),
    });
    expect(orgsNeedingBillingCheck(data)).toEqual([]);
    expect(assessCameraHealth(data).map((signal) => signal.kind)).toEqual([
      'results_lost',
      'results_refused',
    ]);
  });
});
