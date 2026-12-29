import { z } from 'zod';
import type { LossCountersReading } from './loss-counters';

export const AGENT_STOP_REASONS = [
  'app_quit',
  'update',
  'restart',
  'system_shutdown',
  'user_logoff',
  'signal',
  'unknown',
] as const;

export type AgentStopReason = (typeof AGENT_STOP_REASONS)[number];

/** Only known lifecycle reasons may reach stop telemetry. */
export function readStopReason(value: unknown): AgentStopReason {
  return AGENT_STOP_REASONS.find((reason) => reason === value) ?? 'unknown';
}

const counterKey = /^[a-z0-9_]{1,64}$/;
const cameraCountersSchema = z
  .record(
    z.string().uuid(),
    z
      .record(z.string().regex(counterKey), z.number().int().min(0).max(10_000_000))
      .refine((counters) => Object.keys(counters).length <= 64),
  )
  .refine((cameras) => Object.keys(cameras).length <= 25)
  .refine(
    (cameras) =>
      new Set(Object.keys(cameras).map((id) => id.toLowerCase())).size ===
      Object.keys(cameras).length,
  );

export function readCameraCounters(
  value: unknown,
):
  | { kind: 'absent' }
  | { kind: 'malformed' }
  | { kind: 'counted'; byCamera: Record<string, Record<string, number>> } {
  if (value === undefined) return { kind: 'absent' };
  const parsed = cameraCountersSchema.safeParse(value);
  if (!parsed.success) return { kind: 'malformed' };
  return {
    kind: 'counted',
    byCamera: Object.fromEntries(
      Object.entries(parsed.data)
        .map(
          ([id, counters]) =>
            [
              id,
              Object.fromEntries(Object.entries(counters).filter(([, count]) => count > 0)),
            ] as const,
        )
        .filter(([, counters]) => Object.keys(counters).length > 0),
    ),
  };
}

const previousExitSchema = z
  .object({
    kind: z.enum(['clean', 'unclean', 'crash', 'forced', 'watchdog']),
    reason: z.enum(AGENT_STOP_REASONS).optional(),
    exit_code: z.number().int().min(-2_147_483_648).max(4_294_967_295).nullable().optional(),
    signal: z
      .string()
      .regex(/^[A-Z0-9]{1,16}$/)
      .nullable()
      .optional(),
    consecutive_crashes: z.number().int().min(0).max(100).optional(),
    gave_up: z
      .object({
        kind: z.enum(['crash', 'watchdog']),
        at: z.string().datetime({ offset: true }),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export type PreviousExit = z.infer<typeof previousExitSchema>;

export function readPreviousExit(value: unknown): PreviousExit | null {
  const parsed = previousExitSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readRunId(value: unknown): string | null {
  const parsed = z.string().uuid().safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readQueuedResults(value: unknown): number | null {
  const parsed = z.number().int().min(0).max(1_000_000).safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function agentCountersFromHeartbeat(input: {
  silentLosses: LossCountersReading;
  questions: LossCountersReading;
  droppedSinceReport: number | undefined;
  queuedResults: number | null;
  recognitionReady: boolean | undefined;
}): Record<string, number> {
  const counters: Record<string, number> = { heartbeats: 1 };
  for (const [prefix, reading] of [
    ['loss', input.silentLosses],
    ['question', input.questions],
  ] as const) {
    if (reading.kind !== 'counted') continue;
    for (const [cause, count] of Object.entries(reading.newSinceReport)) {
      if (count.since_report > 0) counters[prefix + '_' + cause] = count.since_report;
    }
  }
  if (input.droppedSinceReport !== undefined && input.droppedSinceReport > 0)
    counters.dropped_results = input.droppedSinceReport;
  if (input.queuedResults !== null && input.queuedResults > 0)
    counters.queued_results_max = input.queuedResults;
  if (input.recognitionReady === false) counters.not_ready_heartbeats = 1;
  return counters;
}

const priorityKeys = [
  'heartbeats',
  'dropped_results',
  'queued_results_max',
  'not_ready_heartbeats',
] as const;

/** A malformed or oversized map must not discard the lifecycle event in its RPC. */
export function clampCounterMap(map: Record<string, number>): {
  counters: Record<string, number>;
  dropped: number;
} {
  const keys = [
    ...priorityKeys,
    ...Object.keys(map)
      .filter((key) => key.startsWith('loss_'))
      .sort(),
    ...Object.keys(map)
      .filter((key) => key.startsWith('question_'))
      .sort(),
  ];
  const entries: [string, number][] = [];
  for (const key of keys) {
    const value = map[key];
    if (value === undefined || !counterKey.test(key) || !Number.isInteger(value) || value < 0)
      continue;
    if (entries.length === 64) break;
    entries.push([key, Math.min(value, 10_000_000)]);
  }
  return {
    counters: Object.fromEntries(entries),
    dropped: Object.keys(map).length - entries.length,
  };
}

export type AgentLifecycle =
  | { kind: 'stopped'; run_id: string; reason: AgentStopReason; agent_version?: string }
  | { kind: 'started'; run_id: string; previous_exit: PreviousExit; agent_version?: string };

export function buildLifecycle(input: {
  offline: boolean;
  stopReason: AgentStopReason;
  runId: string | null;
  previousExit: PreviousExit | null;
  agentVersion: string | undefined;
}): AgentLifecycle | null {
  const version =
    input.agentVersion && input.agentVersion.length <= 32
      ? { agent_version: input.agentVersion }
      : {};
  if (input.offline)
    return {
      kind: 'stopped',
      run_id: input.runId ?? crypto.randomUUID(),
      reason: input.stopReason,
      ...version,
    };
  if (input.previousExit && input.runId)
    return { kind: 'started', run_id: input.runId, previous_exit: input.previousExit, ...version };
  return null;
}
