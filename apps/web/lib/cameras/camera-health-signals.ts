/** Pure operations signals; the loader alone reads private hourly telemetry. */
export interface AgentHealthHour {
  organizationId: string;
  agentId: string;
  hour: string;
  counters: Readonly<Record<string, number>>;
}

export interface CameraHealthHour extends AgentHealthHour {
  cameraId: string;
}

export interface CameraHealthInput {
  now: Date;
  /** Only organizations that still exist and have not been soft-deleted. */
  organizationIds: ReadonlySet<string>;
  cameraHours: readonly CameraHealthHour[];
  agentHours: readonly AgentHealthHour[];
  lifecycleEvents: readonly {
    organizationId: string;
    agentId: string;
    kind: 'started' | 'stopped';
    previousExit: unknown;
    occurredAt: string;
  }[];
  agents: readonly {
    id: string;
    organizationId: string;
    lastHeartbeatAt: string | null;
  }[];
  /** Active RTSP cameras only; do not page about an intentionally paused camera. */
  cameras: readonly {
    id: string;
    organizationId: string;
    lastSeenAt: string | null;
  }[];
  billing: {
    pausedOrgIds: ReadonlySet<string>;
    unknownOrgIds: ReadonlySet<string>;
  };
  /**
   * Workspaces not on the facility allowlist (`CAMERA_CLIP_EGRESS_ORGANIZATION_IDS`).
   * Their Helpers are told not to read, so sustained not-ready frames are
   * expected, not a fault. A deployment whose recognition is not configured is
   * never listed here: that outage pages as recognition_not_ready/reads_failing.
   */
  clipReadingOffOrgIds?: ReadonlySet<string>;
  geminiDailyTotals:
    | readonly {
        dayUtc: string;
        reads: number;
        unpricedReads: number;
        costMicros: number;
      }[]
    | null;
}

export type CameraHealthSignalKind =
  | 'reads_failing'
  | 'reads_paused_billing'
  | 'recognition_not_ready'
  | 'recognition_paused_billing'
  | 'clip_reading_off'
  | 'runtime_gave_up'
  | 'results_lost'
  | 'gemini_unpriced_reads'
  | 'gemini_daily_burn'
  | 'empty_reads_high'
  | 'frames_without_reaches'
  | 'clip_queue_overflow'
  | 'low_frame_rate'
  | 'results_refused'
  | 'results_parked_5xx'
  | 'toward_lens_capped'
  | 'toward_lens_held'
  | 'telemetry_missing';

export interface CameraHealthSignal {
  kind: CameraHealthSignalKind;
  severity: 'stop' | 'watch';
  organizationId?: string;
  cameraId?: string;
  agentId?: string;
  numbers: Record<string, number | string>;
}

/**
 * production-monitoring.md, Automated camera-health check: the meter bills thinking
 * as output (X-5, WS9-T4) for reads after this deploy; the deploy day is mixed.
 */
export const GEMINI_COST_BASIS: 'metered_excluding_reasoning' | 'metered_including_reasoning' =
  'metered_including_reasoning';

export const CAMERA_HEALTH_THRESHOLDS = {
  /** production-monitoring.md, Automated camera-health check: sustained reader outage. */
  readFailureWindowHours: 3,
  /** production-monitoring.md: five failed camera reads before a ratio can page. */
  readFailedMin: 5,
  /** production-monitoring.md: at least half the attempted reads fail. */
  readFailureShare: 0.5,
  /** production-monitoring.md: old Helpers lack a successful-read denominator. */
  agentReadFailedMin: 10,
  /** production-monitoring.md: not-ready frames must persist in both complete hours. */
  notReadyWindowHours: 2,
  /** production-monitoring.md: at least 600 skipped frames in each such hour. */
  notReadyFramesMin: 600,
  /** production-monitoring.md: three crash restarts in the rolling day. */
  runtimeCrashMin: 3,
  /**
   * production-monitoring.md, S5 stop line: metered daily spend above $3 per
   * active network camera (WS9-D5 override, 2026-10-20; through 2026-12-31). A
   * monitoring line, not a provider cap. Applied to at least one camera.
   */
  geminiDailyCostMicrosPerCamera: 3_000_000,
  /** production-monitoring.md: empty-read share needs at least 20 reads. */
  emptyReadsMin: 20,
  /** production-monitoring.md: 80% empty reads is a baseline warning. */
  emptyReadShare: 0.8,
  /** production-monitoring.md: eight monitored hours without a candidate or reach. */
  noReachWindowHours: 8,
  /** production-monitoring.md: 9,000 frames is roughly half an hour at 5 Hz. */
  noReachFramesPerHour: 9_000,
  /** production-monitoring.md: five clip-queue questions in any one complete hour. */
  queueFullMin: 5,
  /** production-monitoring.md: assess frame rate only after half an hour monitored. */
  frameRateSecondsMin: 1_800,
  /** production-monitoring.md: below 3.5 Hz is a baseline warning. */
  framesPerSecondMin: 3.5,
  /** production-monitoring.md, toward-lens drops: one cap drop reopens WS11's watch. */
  towardLensCappedMin: 1,
  /** production-monitoring.md, toward-lens drops: WS11 revisits held_to_lens > 0. */
  towardLensHeldMin: 1,
  /** production-monitoring.md, toward-lens drops: use 24 complete hours of evidence. */
  towardLensWindowHours: 24,
  /** production-monitoring.md: daily counter windows use complete UTC hours. */
  historyWindowHours: 24,
} as const;

const HOUR_MS = 3_600_000;
const t = CAMERA_HEALTH_THRESHOLDS;
type Scope = Pick<CameraHealthSignal, 'organizationId' | 'cameraId' | 'agentId'>;
type Counters = Readonly<Record<string, number>>;
interface BillingCandidate {
  scope: Scope;
  numbers: CameraHealthSignal['numbers'];
}

function key(organizationId: string, id: string): string {
  return JSON.stringify([organizationId, id]);
}

function group<T>(rows: readonly T[], identify: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = identify(row);
    const existing = groups.get(id);
    if (existing) existing.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function count(counters: Counters, name: string): number {
  const value = counters[name];
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function sum(rows: readonly AgentHealthHour[], name: string): number {
  return rows.reduce((total, row) => total + count(row.counters, name), 0);
}

function inHours<T extends AgentHealthHour>(rows: readonly T[], end: number, hours: number): T[] {
  return rows.filter((row) => {
    const stamp = Date.parse(row.hour);
    return stamp >= end - hours * HOUR_MS && stamp < end;
  });
}

function prepare(input: CameraHealthInput) {
  const end = Math.floor(input.now.getTime() / HOUR_MS) * HOUR_MS;
  const activeCameras = new Set(input.cameras.map((row) => key(row.organizationId, row.id)));
  const cameraHours = inHours(input.cameraHours, end, t.historyWindowHours).filter((row) =>
    input.organizationIds.has(row.organizationId),
  );
  const agentHours = inHours(input.agentHours, end, t.historyWindowHours).filter((row) =>
    input.organizationIds.has(row.organizationId),
  );
  return {
    end,
    cameras: group(
      cameraHours.filter((row) => activeCameras.has(key(row.organizationId, row.cameraId))),
      (row) => key(row.organizationId, row.cameraId),
    ),
    agents: group(agentHours, (row) => key(row.organizationId, row.agentId)),
    // A paused camera still proves the Helper supports per-camera telemetry.
    // Excluding it here would turn its aggregate history into an old-Helper outage.
    cameraRowsByAgent: group(cameraHours, (row) => key(row.organizationId, row.agentId)),
  };
}
type Prepared = ReturnType<typeof prepare>;

function cameraScope(rows: readonly CameraHealthHour[]): Scope {
  const first = rows[0]!;
  const owners = new Set(rows.map((row) => row.agentId));
  return {
    organizationId: first.organizationId,
    cameraId: first.cameraId,
    ...(owners.size === 1 ? { agentId: first.agentId } : {}),
  };
}

function agentScope(rows: readonly AgentHealthHour[]): Scope {
  return { organizationId: rows[0]!.organizationId, agentId: rows[0]!.agentId };
}

function hasCameraRows(prepared: Prepared, row: AgentHealthHour, hours: number): boolean {
  return (
    inHours(
      prepared.cameraRowsByAgent.get(key(row.organizationId, row.agentId)) ?? [],
      prepared.end,
      hours,
    ).length > 0
  );
}

function hourlyRows(rows: readonly AgentHealthHour[]): Map<number, AgentHealthHour[]> {
  return new Map(
    [...group(rows, (row) => String(Date.parse(row.hour)))].map(([hour, batch]) => [
      Number(hour),
      batch,
    ]),
  );
}

function readFailureCandidates(prepared: Prepared): BillingCandidate[] {
  const candidates: BillingCandidate[] = [];
  for (const rows of prepared.cameras.values()) {
    const recent = inHours(rows, prepared.end, t.readFailureWindowHours);
    const failed = sum(recent, 'question_read_failed');
    const reads = sum(recent, 'reads');
    if (failed >= t.readFailedMin && failed / (reads + failed) >= t.readFailureShare)
      candidates.push({
        scope: cameraScope(rows),
        numbers: { window_hours: t.readFailureWindowHours, failed, reads },
      });
  }
  for (const rows of prepared.agents.values()) {
    if (hasCameraRows(prepared, rows[0]!, t.readFailureWindowHours)) continue;
    const failed = sum(
      inHours(rows, prepared.end, t.readFailureWindowHours),
      'question_read_failed',
    );
    if (failed >= t.agentReadFailedMin)
      candidates.push({
        scope: agentScope(rows),
        numbers: { window_hours: t.readFailureWindowHours, failed },
      });
  }
  return candidates;
}

function notReadyCandidates(prepared: Prepared): BillingCandidate[] {
  const candidates: BillingCandidate[] = [];
  const add = (rows: readonly AgentHealthHour[], scope: Scope, perCamera: boolean) => {
    const recent = inHours(rows, prepared.end, t.notReadyWindowHours);
    const hourly = hourlyRows(recent);
    for (let ago = 1; ago <= t.notReadyWindowHours; ago += 1) {
      const batch = hourly.get(prepared.end - ago * HOUR_MS) ?? [];
      if (
        sum(batch, 'loss_frames_not_ready') < t.notReadyFramesMin ||
        (perCamera && sum(batch, 'frames') > 0)
      )
        return;
    }
    const owners = new Set(recent.map((row) => key(row.organizationId, row.agentId)));
    const heartbeatRows = [...owners].flatMap((owner) =>
      inHours(prepared.agents.get(owner) ?? [], prepared.end, t.notReadyWindowHours),
    );
    candidates.push({
      scope,
      numbers: {
        window_hours: t.notReadyWindowHours,
        frames_not_ready: sum(recent, 'loss_frames_not_ready'),
        heartbeats: sum(heartbeatRows, 'heartbeats'),
        not_ready_heartbeats: sum(heartbeatRows, 'not_ready_heartbeats'),
      },
    });
  };
  for (const rows of prepared.cameras.values()) add(rows, cameraScope(rows), true);
  for (const rows of prepared.agents.values()) {
    if (!hasCameraRows(prepared, rows[0]!, t.notReadyWindowHours))
      add(rows, agentScope(rows), false);
  }
  return candidates;
}

/** Billing alone never creates a camera fault; check only failing-read or not-ready candidates. */
export function orgsNeedingBillingCheck(input: CameraHealthInput): string[] {
  const prepared = prepare(input);
  return [
    ...new Set(
      [...readFailureCandidates(prepared), ...notReadyCandidates(prepared)].map(
        (candidate) => candidate.scope.organizationId!,
      ),
    ),
  ].sort();
}

export function assessCameraHealth(input: CameraHealthInput): CameraHealthSignal[] {
  const prepared = prepare(input);
  const signals: CameraHealthSignal[] = [];
  const emit = (
    kind: CameraHealthSignalKind,
    severity: CameraHealthSignal['severity'],
    scope: Scope,
    numbers: CameraHealthSignal['numbers'],
  ) => {
    signals.push({ kind, severity, ...scope, numbers });
  };

  const emitBillingCandidate = (
    kind: 'reads_failing' | 'recognition_not_ready',
    pausedKind: 'reads_paused_billing' | 'recognition_paused_billing',
    { scope, numbers }: BillingCandidate,
  ) => {
    const org = scope.organizationId!;
    // Not approved by its facility outranks billing: nothing would read even with credit.
    if (input.clipReadingOffOrgIds?.has(org)) emit('clip_reading_off', 'watch', scope, numbers);
    else if (input.billing.pausedOrgIds.has(org)) emit(pausedKind, 'watch', scope, numbers);
    else
      emit(kind, 'stop', scope, {
        ...numbers,
        ...(input.billing.unknownOrgIds.has(org) ? { billing_state_unknown: 1 } : {}),
      });
  };
  for (const candidate of readFailureCandidates(prepared))
    emitBillingCandidate('reads_failing', 'reads_paused_billing', candidate);
  for (const candidate of notReadyCandidates(prepared))
    emitBillingCandidate('recognition_not_ready', 'recognition_paused_billing', candidate);

  const lensSignals = (rows: readonly AgentHealthHour[], scope: Scope, perCamera: boolean) => {
    const held = sum(rows, 'loss_held_to_lens');
    const sent = sum(rows, 'loss_held_to_lens_sent');
    const capped = sum(rows, 'loss_held_to_lens_capped');
    const reaches = sum(rows, 'reaches_closed');
    const common = { window_hours: t.towardLensWindowHours, held, sent, capped };
    if (capped >= t.towardLensCappedMin)
      emit('toward_lens_capped', 'watch', scope, {
        ...common,
        empty_reply: sum(rows, 'loss_empty_reply'),
        ...(perCamera ? { reaches_closed: reaches, reads: sum(rows, 'reads') } : {}),
      });
    if (held >= t.towardLensHeldMin)
      emit('toward_lens_held', 'watch', scope, {
        ...common,
        fallback_engaged: sent + capped > 0 ? 1 : 0,
        ...(perCamera
          ? {
              reaches_closed: reaches,
              ...(reaches + held + capped > 0
                ? {
                    held_share_permille: Math.floor(
                      (1000 * (held + capped)) / (reaches + held + capped),
                    ),
                  }
                : {}),
            }
          : {}),
      });
  };

  const queueSignal = (rows: readonly AgentHealthHour[], scope: Scope) => {
    const peak = Math.max(
      0,
      ...[...hourlyRows(rows).values()].map((batch) => sum(batch, 'question_queue_full')),
    );
    if (peak >= t.queueFullMin)
      emit('clip_queue_overflow', 'watch', scope, {
        window_hours: t.historyWindowHours,
        question_queue_full_max: peak,
      });
  };

  for (const rows of prepared.cameras.values()) {
    const scope = cameraScope(rows);
    const allReads = sum(rows, 'reads');
    const empty = sum(rows, 'loss_empty_reply');
    if (allReads >= t.emptyReadsMin && empty / allReads >= t.emptyReadShare) {
      emit('empty_reads_high', 'watch', scope, {
        window_hours: t.historyWindowHours,
        reads: allReads,
        empty_reply: empty,
      });
    }
    const reachRows = inHours(rows, prepared.end, t.noReachWindowHours);
    const reachHours = hourlyRows(reachRows);
    const monitoredEveryHour = Array.from({ length: t.noReachWindowHours }, (_, i) =>
      sum(reachHours.get(prepared.end - (i + 1) * HOUR_MS) ?? [], 'frames'),
    ).every((frames) => frames >= t.noReachFramesPerHour);
    if (
      monitoredEveryHour &&
      sum(reachRows, 'windows_eligible_candidate') === 0 &&
      sum(reachRows, 'reaches_closed') === 0
    ) {
      emit('frames_without_reaches', 'watch', scope, {
        window_hours: t.noReachWindowHours,
        frames: sum(reachRows, 'frames'),
        windows_inside_palm: sum(reachRows, 'windows_inside_palm'),
        windows_short_candidate: sum(reachRows, 'windows_short_candidate'),
        windows_shallow_candidate: sum(reachRows, 'windows_shallow_candidate'),
      });
    }
    const lowRate = [...hourlyRows(rows).values()]
      .map((batch) => ({
        frames: sum(batch, 'frames'),
        monitored_seconds: sum(batch, 'monitored_seconds'),
      }))
      .filter(
        (batch) =>
          batch.monitored_seconds >= t.frameRateSecondsMin &&
          batch.frames / batch.monitored_seconds < t.framesPerSecondMin,
      )
      .sort((a, b) => a.frames / a.monitored_seconds - b.frames / b.monitored_seconds)[0];
    if (lowRate)
      emit('low_frame_rate', 'watch', scope, { window_hours: t.historyWindowHours, ...lowRate });
    queueSignal(rows, scope);
    lensSignals(rows, scope, true);
  }

  for (const rows of prepared.agents.values()) {
    const scope = agentScope(rows);
    if (!hasCameraRows(prepared, rows[0]!, t.historyWindowHours)) {
      queueSignal(rows, scope);
      lensSignals(rows, scope, false);
    }
    // Transport losses belong to the process, even when it also reports camera counters.
    for (const [counter, kind, severity] of [
      ['loss_results_parked_expired', 'results_lost', 'stop'],
      ['loss_results_rejected_4xx', 'results_refused', 'watch'],
      ['loss_results_parked_5xx', 'results_parked_5xx', 'watch'],
    ] as const) {
      const total = sum(rows, counter);
      if (total > 0)
        emit(kind, severity, scope, { window_hours: t.historyWindowHours, [counter]: total });
    }
  }

  const now = input.now.getTime();
  const started = input.lifecycleEvents.filter(
    (event) =>
      event.kind === 'started' &&
      input.organizationIds.has(event.organizationId) &&
      Date.parse(event.occurredAt) >= now - t.historyWindowHours * HOUR_MS &&
      Date.parse(event.occurredAt) <= now,
  );
  // A stored 'started' event is the successful heartbeat after a previous exit.
  // A permanent crash loop cannot report one; the separate liveness cron covers it.
  for (const events of group(started, (event) =>
    key(event.organizationId, event.agentId),
  ).values()) {
    const exits = events
      .map((event) => event.previousExit)
      .filter(
        (exit): exit is Record<string, unknown> =>
          typeof exit === 'object' && exit !== null && !Array.isArray(exit),
      );
    const crashes = exits.filter((exit) => exit.kind === 'crash').length;
    const gaveUp = exits.some((exit) => typeof exit.gave_up === 'object' && exit.gave_up !== null);
    if (gaveUp || crashes >= t.runtimeCrashMin)
      emit(
        'runtime_gave_up',
        'stop',
        { organizationId: events[0]!.organizationId, agentId: events[0]!.agentId },
        { window_hours: t.historyWindowHours, crashes, gave_up: gaveUp ? 1 : 0 },
      );
  }

  for (const agent of input.agents) {
    if (!input.organizationIds.has(agent.organizationId) || agent.lastHeartbeatAt === null)
      continue;
    const beat = Date.parse(agent.lastHeartbeatAt);
    if (beat < prepared.end - HOUR_MS || beat >= prepared.end || !Number.isFinite(beat)) continue;
    const rows = inHours(
      prepared.agents.get(key(agent.organizationId, agent.id)) ?? [],
      prepared.end,
      1,
    );
    if (sum(rows, 'heartbeats') === 0)
      emit(
        'telemetry_missing',
        'watch',
        { organizationId: agent.organizationId, agentId: agent.id },
        { window_hours: 1, heartbeats: 0 },
      );
  }

  // S5's daily total covers every organization, so its line counts every active
  // network camera in a live organization.
  const activeCameras = new Set(
    input.cameras
      .filter((camera) => input.organizationIds.has(camera.organizationId))
      .map((camera) => key(camera.organizationId, camera.id)),
  ).size;
  const burnLineMicros = t.geminiDailyCostMicrosPerCamera * Math.max(1, activeCameras);
  for (const totals of input.geminiDailyTotals ?? []) {
    if (totals.dayUtc !== input.now.toISOString().slice(0, 10)) continue;
    const numbers = {
      reads: totals.reads,
      unpriced_reads: totals.unpricedReads,
      cost_micros: totals.costMicros,
      cost_basis: GEMINI_COST_BASIS,
    };
    if (totals.unpricedReads > 0) emit('gemini_unpriced_reads', 'stop', {}, numbers);
    if (totals.costMicros > burnLineMicros)
      emit(
        'gemini_daily_burn',
        'stop',
        {},
        {
          ...numbers,
          active_cameras: activeCameras,
          line_micros: burnLineMicros,
        },
      );
  }
  return signals;
}
