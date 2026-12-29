import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import log from 'electron-log';
import type { CameraHelperStatus } from './contracts';
import { isCameraIdentifier, validLiveFrame, type CameraFrameSource } from './camera-live-frames';
import type { CameraEvidenceRuntime } from './camera-evidence';
import { nextFailureMemory, summarizeDiagnostics, type FailureMemory } from './camera-diagnostics';
import type { HelperLaunchSpec } from './helper-path';

const POLL_INTERVAL_MS = 5_000;
export const SHUTDOWN_GRACE_MS = 55_000;
export const SHUTDOWN_CONTROL_TIMEOUT_MS = 10_000;
export const FORCED_SHUTDOWN_CLOSE_MS = 5_000;
export const DESKTOP_HELPER_CONFLICT_EXIT_CODE = 73;
const UNHEALTHY_POLL_LIMIT = 3;
const MAX_WATCHDOG_RESTARTS = 3;
const MAX_CRASH_RESTARTS = 3;
const WATCHDOG_RECOVERY_MS = 5 * 60_000;
const WORKSPACE_SWITCH_TIMEOUT_MS = 2 * 60_000;
const STARTUP_READINESS_TIMEOUT_MS = 20_000;
const DESKTOP_READINESS_CONTEXT = 'procuremate-desktop-ready-v1';
const DESKTOP_READINESS_PREFIX = 'PROCUREMATE_DESKTOP_READY_V1:';
const MAX_READINESS_LINE_LENGTH = 512;
const RESTART_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000] as const;

export type HelperStopReason =
  'app_quit' | 'update' | 'restart' | 'system_shutdown' | 'user_logoff' | 'signal';

export const GIVE_UP_RETRY_MS = 15 * 60_000;

export interface HelperExit {
  code: number | null;
  signal: string | null;
  kind: 'crash' | 'forced' | 'watchdog';
}

export interface HelperGiveUp {
  kind: 'crash' | 'watchdog';
  at: string;
  attempts: number;
}

/** Keep this envelope within the Helper's strict previous-exit parser. */
export function buildPreviousExitEnv({
  lastExit,
  consecutiveCrashes,
  giveUp,
}: {
  lastExit: HelperExit | null;
  consecutiveCrashes: number;
  giveUp: HelperGiveUp | null;
}): string | undefined {
  if (lastExit === null && giveUp === null) return undefined;
  return JSON.stringify({
    kind: lastExit?.kind ?? giveUp?.kind,
    exit_code: lastExit?.code ?? null,
    signal: lastExit?.signal ?? null,
    consecutive_crashes: Math.min(100, safeCount(consecutiveCrashes)),
    gave_up: giveUp === null ? null : { kind: giveUp.kind, at: giveUp.at },
  });
}

export type WorkspaceSwitchRefusalReason =
  'pending_evidence' | 'capture_wont_stop' | 'not_paired' | 'internal';

const WORKSPACE_SWITCH_REFUSAL_REASONS = new Set<WorkspaceSwitchRefusalReason>([
  'pending_evidence',
  'capture_wont_stop',
  'not_paired',
  'internal',
]);
const WORKSPACE_SWITCH_ERROR_PREFIX = 'workspace_switch_refused:';

type RuntimeSnapshot = Record<string, unknown>;
type RequestJson = (
  port: number,
  path: string,
  token: string,
  method?: 'GET' | 'POST',
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<RuntimeSnapshot>;
type SpawnChild = (launch: HelperLaunchSpec, environment: NodeJS.ProcessEnv) => ChildProcess;
type TokenFactory = () => string;

export interface HelperSupervisorOptions {
  pollIntervalMs?: number;
  shutdownGraceMs?: number;
  unhealthyPollLimit?: number;
  maxWatchdogRestarts?: number;
  maxCrashRestarts?: number;
  watchdogRecoveryMs?: number;
  giveUpRetryMs?: number;
  formatRetryTime?: (date: Date) => string;
  startupReadinessTimeoutMs?: number;
  requestJson?: RequestJson;
  spawnChild?: SpawnChild;
  tokenFactory?: TokenFactory;
}

interface HealthWaiter {
  resolve: (status: CameraHelperStatus) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

export class HelperHealthTimeoutError extends Error {
  readonly code = 'helper_health_timeout';

  constructor() {
    super('Timed out waiting for authenticated camera runtime health.');
    this.name = 'HelperHealthTimeoutError';
  }
}

class CameraControlResponseError extends Error {
  constructor(
    readonly statusCode: number | undefined,
    readonly payload: RuntimeSnapshot | null,
  ) {
    super(`camera control returned ${statusCode ?? 'no status'}`);
    this.name = 'CameraControlResponseError';
  }
}

export class WorkspaceSwitchRefusalError extends Error {
  constructor(readonly reason: WorkspaceSwitchRefusalReason) {
    super(`${WORKSPACE_SWITCH_ERROR_PREFIX}${reason}`);
    this.name = 'WorkspaceSwitchRefusalError';
  }
}

export function safeWorkspaceSwitchRefusalReason(
  value: unknown,
): WorkspaceSwitchRefusalReason | null {
  return typeof value === 'string' &&
    WORKSPACE_SWITCH_REFUSAL_REASONS.has(value as WorkspaceSwitchRefusalReason)
    ? (value as WorkspaceSwitchRefusalReason)
    : null;
}

function safeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeRelinkReason(value: unknown): CameraHelperStatus['relinkReason'] {
  if (typeof value !== 'object' || value === null) return null;
  const reason = (value as Record<string, unknown>).reason;
  return reason === 'cloud_rejected' || reason === 'workspace_switch' ? reason : null;
}

function configuredCameraCount(cameras: unknown[]): number {
  return cameras.filter(
    (camera) =>
      typeof camera === 'object' &&
      camera !== null &&
      (camera as Record<string, unknown>).monitoring_configured === true,
  ).length;
}

function recognitionState(
  snapshot: RuntimeSnapshot,
  configuredCount: number,
): { ready: boolean; fault: string | null } {
  // Linking or pausing all cameras does not require recognition. A configured
  // camera still requires cloud configuration and bundled palms on resume.
  if (configuredCount === 0) return { ready: true, fault: null };

  // Not ready without a fault means still starting: the runtime is verifying
  // cloud configuration or bundled palms, and nothing is wrong yet.
  const fault = safeString(snapshot.recognition_fault);
  return { ready: snapshot.recognition_ready === true && fault === null, fault };
}

const spawnHelper: SpawnChild = (launch, environment) =>
  spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: environment,
    // stdout is a parent-only readiness channel. The frozen helper writes one
    // authenticated line after it owns the bridge; every other byte is discarded.
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });

function expectedReadinessLine(token: string): string {
  const proof = createHmac('sha256', token).update(DESKTOP_READINESS_CONTEXT).digest('base64url');
  return `${DESKTOP_READINESS_PREFIX}${proof}`;
}

function matchesReadinessLine(line: string, expected: string): boolean {
  const candidate = Buffer.from(line, 'utf8');
  const target = Buffer.from(expected, 'utf8');
  return candidate.length === target.length && timingSafeEqual(candidate, target);
}

export function summarizeRuntimeState(
  snapshot: RuntimeSnapshot,
  restartCount: number,
  failureMemory?: FailureMemory,
  now = Date.now(),
): CameraHelperStatus {
  const cameras = Array.isArray(snapshot.cameras) ? snapshot.cameras : [];
  const workerFault = safeString(snapshot.monitoring_fault);
  const configuredCount = configuredCameraCount(cameras);
  const recognition = recognitionState(snapshot, configuredCount);
  return {
    phase: recognition.ready ? 'running' : recognition.fault ? 'degraded' : 'starting',
    version: typeof snapshot.version === 'string' ? snapshot.version : null,
    paired: snapshot.paired === true,
    agentId:
      snapshot.paired === true && isCameraIdentifier(snapshot.agent_id)
        ? snapshot.agent_id.toLowerCase()
        : null,
    discoveredCameraCount: cameras.length,
    configuredCameraCount: configuredCount,
    // Keep the existing user-facing field as the one problem surface while the
    // raw snapshot keeps worker and model readiness separate. The watchdog may
    // restart a crashed worker, but must not restart-loop while cloud
    // configuration is unavailable.
    monitoringFault: workerFault ?? recognition.fault,
    cloudError: typeof snapshot.cloud_error === 'string' ? snapshot.cloud_error : null,
    storageWarning: safeString(snapshot.storage_warning),
    authenticationRequired: safeString(snapshot.authentication_required),
    relinkReason: safeRelinkReason(snapshot.relink_note),
    pairingCodeExpired: snapshot.pairing_code_expired === true,
    droppedResultsTotal: safeCount(snapshot.dropped_results_total),
    droppedResultsSinceReport: safeCount(snapshot.dropped_results_since_report),
    runtimeWarning: null,
    restartCount,
    updatedAt: new Date().toISOString(),
    diagnostics: summarizeDiagnostics(snapshot.diagnostics, failureMemory, now),
  };
}

/** The status reported before the helper has started, or after it has stopped. */
export function stoppedHelperStatus(): CameraHelperStatus {
  return {
    phase: 'stopped',
    diagnostics: null,
    version: null,
    paired: false,
    agentId: null,
    discoveredCameraCount: 0,
    configuredCameraCount: 0,
    monitoringFault: null,
    cloudError: null,
    storageWarning: null,
    authenticationRequired: null,
    relinkReason: null,
    pairingCodeExpired: false,
    droppedResultsTotal: 0,
    droppedResultsSinceReport: 0,
    runtimeWarning: null,
    restartCount: 0,
    updatedAt: new Date().toISOString(),
  };
}

function requestJson(
  port: number,
  path: string,
  token: string,
  method: 'GET' | 'POST' = 'GET',
  timeoutMs = 2_000,
  signal?: AbortSignal,
): Promise<RuntimeSnapshot> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: { 'X-Desktop-Token': token, 'Content-Length': '0' },
        timeout: timeoutMs,
        signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        // The request can succeed before its response stream is interrupted.
        // Reject that stream failure so health polling and shutdown can recover.
        response.on('error', reject);
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 3 * 1024 * 1024) {
            request.destroy(new Error('camera control response exceeded its limit'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          let payload: RuntimeSnapshot;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RuntimeSnapshot;
          } catch (error) {
            if (response.statusCode !== 200) {
              reject(new CameraControlResponseError(response.statusCode, null));
              return;
            }
            reject(
              error instanceof Error ? error : new Error('camera control returned invalid JSON'),
            );
            return;
          }
          if (response.statusCode !== 200) {
            reject(new CameraControlResponseError(response.statusCode, payload));
            return;
          }
          resolve(payload);
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('camera control timed out')));
    request.on('error', reject);
    request.end();
  });
}

export class HelperSupervisor extends EventEmitter {
  private child: ChildProcess | null = null;
  private failureMemory: FailureMemory | undefined;
  private pollTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private giveUpTimer: NodeJS.Timeout | null = null;
  private pendingRetryOnResume = false;
  private giveUp: HelperGiveUp | null = null;
  private lastExit: HelperExit | null = null;
  private consecutiveCrashes = 0;
  private giveUpRetryGeneration = 0;
  private giveUpRetryQueued: HelperGiveUp | null = null;
  private readonly childExitKinds = new WeakMap<ChildProcess, HelperExit['kind']>();
  private readonly spawnedChildren = new WeakSet<ChildProcess>();
  private stopping = false;
  private desiredRunning = false;
  private powerSuspended = false;
  private liveAgentId: string | null = null;
  private liveGeneration: object = {};
  private evidenceAgentId: string | null = null;
  private evidenceGeneration: object = {};
  private powerSyncPending = false;
  private powerSyncTail: Promise<void> = Promise.resolve();
  private restartCount = 0;
  private consecutiveUnhealthyPolls = 0;
  private watchdogRestarts = 0;
  private crashRestarts = 0;
  private watchdogRestartQueued = false;
  private watchdogHealthySince: number | null = null;
  private healthyChild: ChildProcess | null = null;
  private controlReadyChild: ChildProcess | null = null;
  private readinessCleanup: (() => void) | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private readonly healthWaiters = new Set<HealthWaiter>();
  private token: string | null = null;
  private status: CameraHelperStatus = stoppedHelperStatus();
  private readonly pollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly unhealthyPollLimit: number;
  private readonly maxWatchdogRestarts: number;
  private readonly maxCrashRestarts: number;
  private readonly watchdogRecoveryMs: number;
  private readonly giveUpRetryMs: number;
  private readonly formatRetryTime: (date: Date) => string;
  private readonly startupReadinessTimeoutMs: number;
  private readonly requestState: RequestJson;
  private readonly launchChild: SpawnChild;
  private readonly createToken: TokenFactory;

  constructor(
    private readonly launch: HelperLaunchSpec,
    private readonly port: number,
    options: HelperSupervisorOptions = {},
  ) {
    super();
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.unhealthyPollLimit = options.unhealthyPollLimit ?? UNHEALTHY_POLL_LIMIT;
    this.maxWatchdogRestarts = options.maxWatchdogRestarts ?? MAX_WATCHDOG_RESTARTS;
    this.maxCrashRestarts = options.maxCrashRestarts ?? MAX_CRASH_RESTARTS;
    this.watchdogRecoveryMs = options.watchdogRecoveryMs ?? WATCHDOG_RECOVERY_MS;
    this.giveUpRetryMs = options.giveUpRetryMs ?? GIVE_UP_RETRY_MS;
    this.formatRetryTime =
      options.formatRetryTime ??
      ((date) => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
    this.startupReadinessTimeoutMs =
      options.startupReadinessTimeoutMs ?? STARTUP_READINESS_TIMEOUT_MS;
    this.requestState = options.requestJson ?? requestJson;
    this.launchChild = options.spawnChild ?? spawnHelper;
    this.createToken = options.tokenFactory ?? (() => randomBytes(32).toString('base64url'));
  }

  /**
   * Whether the computer should stay awake for monitoring (PM-619): started by the
   * user and paired. Stop, quit, unlink and a workspace switch all make it false.
   */
  keepsSystemAwake(): boolean {
    return this.desiredRunning && this.status.phase !== 'stopped' && this.status.paired;
  }

  getStatus(): CameraHelperStatus {
    return { ...this.status };
  }

  liveFrameSource(): CameraFrameSource | null {
    const child = this.child;
    const token = this.token;
    const agentId = this.liveAgentId;
    const generation = this.liveGeneration;
    if (
      !child ||
      !token ||
      !agentId ||
      this.controlReadyChild !== child ||
      !this.desiredRunning ||
      this.stopping ||
      this.powerSuspended ||
      this.powerSyncPending
    )
      return null;
    return {
      agentId,
      generation,
      readFrame: async (cameraId, signal) => {
        const unavailable = { cameraId, state: 'unavailable' as const };
        if (!isCameraIdentifier(cameraId) || signal.aborted || this.liveGeneration !== generation)
          return unavailable;
        const frame = await this.requestState(
          this.port,
          `/desktop/live-frame/${cameraId}?agentId=${agentId}`,
          token,
          'GET',
          2_000,
          signal,
        );
        if (signal.aborted || this.liveFrameSource()?.generation !== generation) return unavailable;
        return validLiveFrame(frame, cameraId) ? frame : { cameraId, state: 'offline' };
      },
    };
  }

  private setLiveAgent(agentId: string | null): void {
    if (this.liveAgentId === agentId) return;
    this.liveAgentId = agentId;
    this.liveGeneration = {};
    this.emit('live-reset');
  }

  /**
   * Saved review pictures need only a paired, signed-in Helper whose control
   * channel this process owns. Unlike live frames they stay readable while the
   * monitoring worker is starting or faulted, when its readings still await review.
   */
  evidenceSource(): CameraEvidenceRuntime | null {
    const child = this.child;
    const agentId = this.evidenceAgentId;
    if (
      !child ||
      !this.token ||
      !agentId ||
      this.controlReadyChild !== child ||
      !this.desiredRunning ||
      this.stopping ||
      this.powerSuspended ||
      this.powerSyncPending
    )
      return null;
    return { agentId, generation: this.evidenceGeneration };
  }

  private setEvidenceAgent(agentId: string | null): void {
    if (this.evidenceAgentId === agentId) return;
    this.evidenceAgentId = agentId;
    this.evidenceGeneration = {};
    this.emit('evidence-reset');
  }

  start(): void {
    this.desiredRunning = true;
    void this.enqueueLifecycle(() => {
      if (!this.desiredRunning || this.child || this.restartTimer) return;
      this.stopping = false;
      this.update({ phase: 'starting', runtimeWarning: null, monitoringFault: null });
      this.spawnChild();
    }).catch((error: unknown) => {
      log.error('[camera] could not start embedded runtime', error);
      this.update({
        phase: 'degraded',
        runtimeWarning: 'Built-in camera monitoring could not start. Restart monitoring to retry.',
      });
    });
  }

  restart(reason: HelperStopReason = 'restart'): Promise<CameraHelperStatus> {
    this.setLiveAgent(null);
    this.setEvidenceAgent(null);
    this.desiredRunning = true;
    this.healthyChild = null;
    this.clearGiveUpTimer();
    this.pendingRetryOnResume = false;
    this.giveUp = null;
    return this.restartInternal({ reason, fromGiveUpTimer: false });
  }

  private restartInternal(options: {
    reason: HelperStopReason;
    fromGiveUpTimer: boolean;
    expectedGiveUp?: HelperGiveUp;
    generation?: number;
  }): Promise<CameraHelperStatus> {
    return this.enqueueLifecycle(async () => {
      if (options.fromGiveUpTimer) {
        if (
          !this.desiredRunning ||
          this.stopping ||
          this.giveUp !== options.expectedGiveUp ||
          this.giveUpRetryGeneration !== options.generation
        )
          return this.getStatus();
        if (this.powerSuspended) {
          this.pendingRetryOnResume = true;
          return this.getStatus();
        }
      }
      this.stopping = true;
      this.clearRestartTimer();
      await this.stopChild(options.reason);
      this.stopping = false;
      if (
        options.fromGiveUpTimer &&
        (this.giveUp !== options.expectedGiveUp ||
          this.giveUpRetryGeneration !== options.generation)
      )
        return this.getStatus();
      this.restartCount = 0;
      this.watchdogRestarts = 0;
      this.crashRestarts = 0;
      this.watchdogHealthySince = null;
      this.consecutiveUnhealthyPolls = 0;
      if (!this.desiredRunning) {
        this.update({ phase: 'stopped', runtimeWarning: null, monitoringFault: null });
        return this.getStatus();
      }
      if (options.fromGiveUpTimer && this.powerSuspended) {
        this.pendingRetryOnResume = true;
        return this.getStatus();
      }
      this.update({ phase: 'starting', runtimeWarning: null, monitoringFault: null });
      this.spawnChild();
      return this.getStatus();
    });
  }

  stop(reason: HelperStopReason = 'app_quit'): Promise<void> {
    this.setLiveAgent(null);
    this.setEvidenceAgent(null);
    this.desiredRunning = false;
    this.clearGiveUpTimer();
    this.pendingRetryOnResume = false;
    this.healthyChild = null;
    this.rejectHealthWaiters(new Error('Camera monitoring stopped before it became healthy.'));
    return this.enqueueLifecycle(async () => {
      this.stopping = true;
      this.clearRestartTimer();
      await this.stopChild(reason);
      this.stopping = false;
      this.update({
        phase: 'stopped',
        runtimeWarning: null,
        monitoringFault: null,
        diagnostics: null,
      });
    });
  }

  waitUntilHealthy(timeoutMs: number): Promise<CameraHelperStatus> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(new Error('Camera health timeout must be a positive number.'));
    }
    if (!this.desiredRunning) {
      return Promise.reject(new Error('Camera monitoring is stopped.'));
    }
    if (this.child && this.healthyChild === this.child) {
      return Promise.resolve(this.getStatus());
    }

    return new Promise<CameraHelperStatus>((resolve, reject) => {
      const waiter: HealthWaiter = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          this.healthWaiters.delete(waiter);
          reject(new HelperHealthTimeoutError());
        }, timeoutMs),
      };
      this.healthWaiters.add(waiter);
    });
  }

  handlePowerEvent(suspended: boolean): Promise<void> {
    this.setLiveAgent(null);
    this.setEvidenceAgent(null);
    this.powerSuspended = suspended;
    this.powerSyncPending = true;
    return this.enqueueLifecycle(async () => {
      if (!suspended && this.pendingRetryOnResume) {
        this.pendingRetryOnResume = false;
        void this.retryAfterGiveUp();
      }
      const child = this.child;
      const token = this.token;
      // OS wake must never undo the user's Stop action or send a capability
      // to a different process occupying the loopback port.
      if (!this.desiredRunning || !child || !token || this.controlReadyChild !== child) return;
      await this.syncPowerState(child, token);
      if (!suspended && this.child === child) await this.poll(child, token);
    });
  }

  private syncPowerState(child: ChildProcess, token: string): Promise<void> {
    // Serialize transitions: a slow suspend must not arrive after resume. Keep
    // the requested state pending on failure so ordinary health polls retry it.
    const request = this.powerSyncTail.then(async () => {
      if (
        !this.powerSyncPending ||
        !this.desiredRunning ||
        this.child !== child ||
        this.token !== token ||
        this.controlReadyChild !== child
      )
        return;
      const suspended = this.powerSuspended;
      await this.requestState(
        this.port,
        suspended ? '/desktop/suspend' : '/desktop/resume',
        token,
        'POST',
      );
      if (this.child === child && this.token === token && this.powerSuspended === suspended) {
        this.powerSyncPending = false;
      }
    });
    this.powerSyncTail = request.catch(() => undefined);
    return request;
  }

  switchWorkspace(): Promise<CameraHelperStatus> {
    this.setLiveAgent(null);
    this.setEvidenceAgent(null);
    return this.enqueueLifecycle(async () => {
      const child = this.child;
      const token = this.token;
      if (!this.desiredRunning || !child || !token || this.controlReadyChild !== child) {
        throw new Error('Camera monitoring is stopped.');
      }
      // Quiescing real camera backends is bounded but can take longer than a
      // health poll. Keep this request alive so Electron cannot time out while
      // Python is still deciding whether the tenant boundary is safe to cross.
      try {
        await this.requestState(
          this.port,
          '/desktop/workspace-switch',
          token,
          'POST',
          WORKSPACE_SWITCH_TIMEOUT_MS,
        );
      } catch (error) {
        if (error instanceof WorkspaceSwitchRefusalError) throw error;
        const reason =
          error instanceof CameraControlResponseError
            ? (safeWorkspaceSwitchRefusalReason(error.payload?.reason) ?? 'internal')
            : 'internal';
        throw new WorkspaceSwitchRefusalError(reason);
      }
      if (!(await this.poll(child, token))) {
        throw new WorkspaceSwitchRefusalError('internal');
      }
      return this.getStatus();
    });
  }

  private spawnChild(): void {
    log.info('[camera] starting embedded runtime');
    // A capability belongs to exactly one child generation. It is not sent to
    // the fixed loopback port until this exact child proves its successful bind
    // through the private stdout pipe.
    const token = this.createToken();
    let child: ChildProcess;
    try {
      child = this.launchChild(this.launch, {
        ...process.env,
        PROCUREMATE_DESKTOP_TOKEN: token,
        PROCUREMATE_BRIDGE_PORT: String(this.port),
        PROCUREMATE_PREVIOUS_EXIT: buildPreviousExitEnv({
          lastExit: this.lastExit,
          consecutiveCrashes: this.consecutiveCrashes,
          giveUp: this.giveUp,
        }),
      });
    } catch (error) {
      log.error('[camera] embedded runtime failed to launch', error);
      this.consecutiveCrashes += 1;
      this.lastExit ??= { kind: 'crash', code: null, signal: null };
      this.scheduleCrashRestart();
      return;
    }
    this.failureMemory = undefined;
    this.child = child;
    this.token = token;
    // A fresh runtime starts awake; preserve a pending OS suspend across restart.
    this.powerSyncPending = this.powerSuspended;
    this.healthyChild = null;
    this.controlReadyChild = null;
    this.consecutiveUnhealthyPolls = 0;
    this.watchdogHealthySince = null;
    // Keep an error listener for the full child lifetime. Spawn, kill, and IPC
    // failures may each emit `error`; none is terminal until `close` follows.
    child.on('error', (error) => {
      log.error('[camera] embedded runtime failed to launch', error);
    });
    child.once('spawn', () => this.confirmChildSpawned(child));
    let exitSignal: string | null = null;
    child.once('exit', (code, signal) => {
      exitSignal = signal;
      log.warn('[camera] embedded runtime exited', { code, signal });
    });
    // Node can emit `exit` before inherited stdio handles close. Only `close`
    // proves both the process and ProcureMate's readiness pipe are finished.
    child.once('close', (code) => {
      this.handleChildClose(child, code, exitSignal);
    });
    this.waitForPrivateReadiness(child, token);
  }

  private confirmChildSpawned(child: ChildProcess): void {
    if (this.child !== child || this.spawnedChildren.has(child)) return;
    this.spawnedChildren.add(child);
    // Returning a ChildProcess is not proof of launch: ENOENT can arrive later
    // as error + close. Keep the report until a process can actually receive it.
    this.clearGiveUpTimer();
    this.pendingRetryOnResume = false;
    this.giveUp = null;
    this.lastExit = null;
  }

  private waitForPrivateReadiness(child: ChildProcess, token: string): void {
    this.clearReadinessWait();
    const stdout = child.stdout;
    if (!stdout) {
      queueMicrotask(() =>
        this.failPrivateReadiness(
          child,
          'Built-in camera monitoring did not open its private control channel.',
        ),
      );
      return;
    }

    const expected = expectedReadinessLine(token);
    let buffered = '';
    const onData = (chunk: Buffer | string): void => {
      buffered += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline).replace(/\r$/, '');
        buffered = buffered.slice(newline + 1);
        if (
          line.length <= MAX_READINESS_LINE_LENGTH &&
          matchesReadinessLine(line, expected) &&
          this.child === child &&
          this.token === token &&
          this.desiredRunning
        ) {
          this.confirmChildSpawned(child);
          this.clearReadinessWait();
          // Keep draining stdout so an unexpected child write can never block it.
          stdout.on('error', () => undefined);
          stdout.resume();
          this.controlReadyChild = child;
          this.startPolling(child, token);
          return;
        }
        newline = buffered.indexOf('\n');
      }
      if (buffered.length > MAX_READINESS_LINE_LENGTH) buffered = '';
    };
    const onError = (): void => {
      this.failPrivateReadiness(
        child,
        'Built-in camera monitoring lost its private control channel during startup.',
      );
    };
    const timeout = setTimeout(() => {
      this.failPrivateReadiness(
        child,
        'Timed out waiting for the built-in camera runtime private readiness proof.',
      );
    }, this.startupReadinessTimeoutMs);
    this.readinessCleanup = () => {
      clearTimeout(timeout);
      stdout.removeListener('data', onData);
      stdout.removeListener('error', onError);
    };
    stdout.on('data', onData);
    stdout.once('error', onError);
  }

  private clearReadinessWait(): void {
    this.readinessCleanup?.();
    this.readinessCleanup = null;
  }

  private failPrivateReadiness(child: ChildProcess, errorMessage: string): void {
    if (this.child !== child || !this.desiredRunning || this.controlReadyChild === child) return;
    this.clearReadinessWait();
    this.healthyChild = null;
    this.controlReadyChild = null;
    this.rejectHealthWaiters(new Error(errorMessage));
    this.update({
      phase: 'degraded',
      runtimeWarning:
        'Built-in camera monitoring could not establish private control. ProcureMate is restarting it.',
    });
    child.kill('SIGKILL');
  }

  private releaseChildOwnership(child: ChildProcess): boolean {
    if (this.child !== child) return false;
    this.setLiveAgent(null);
    this.setEvidenceAgent(null);
    this.clearReadinessWait();
    this.child = null;
    this.token = null;
    this.healthyChild = null;
    this.controlReadyChild = null;
    this.stopPolling();
    this.update({ diagnostics: null });
    return true;
  }

  private handleChildClose(
    child: ChildProcess,
    code: number | null = null,
    signal: string | null = null,
  ): void {
    if (!this.releaseChildOwnership(child)) return;
    const kind = this.childExitKinds.get(child);
    if (kind) {
      this.lastExit = { kind, code, signal };
    } else if (!this.stopping && this.desiredRunning) {
      this.lastExit = { kind: 'crash', code, signal };
      this.consecutiveCrashes += 1;
    }
    if (this.stopping || !this.desiredRunning) return;
    // A give-up child can close before the scheduled retry. Keep that timer
    // and its watchdog attribution instead of starting a new crash backoff.
    if (this.giveUp && this.spawnedChildren.has(child)) return;

    if (code === DESKTOP_HELPER_CONFLICT_EXIT_CODE) {
      this.rejectHealthWaiters(
        new Error('Another camera runtime already owns the local setup port.'),
      );
      this.update({
        phase: 'degraded',
        runtimeWarning:
          'Another camera runtime is already running on this computer. Close it, then restart monitoring.',
      });
      return;
    }

    this.scheduleCrashRestart();
  }

  private scheduleCrashRestart(): void {
    if (!this.desiredRunning || this.restartTimer) return;
    if (this.crashRestarts >= this.maxCrashRestarts) {
      this.rejectHealthWaiters(
        new Error('Built-in camera monitoring exhausted its automatic restart attempts.'),
      );
      this.enterGiveUp('crash');
      return;
    }
    const delay = RESTART_DELAYS_MS[Math.min(this.restartCount, RESTART_DELAYS_MS.length - 1)];
    this.crashRestarts += 1;
    this.restartCount += 1;
    this.update({
      phase: 'degraded',
      restartCount: this.restartCount,
      runtimeWarning: 'Built-in camera monitoring exited unexpectedly and will restart.',
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.desiredRunning || this.child) return;
      this.update({ phase: 'starting' });
      this.spawnChild();
    }, delay);
  }

  private enterGiveUp(kind: HelperGiveUp['kind']): void {
    this.clearGiveUpTimer();
    this.pendingRetryOnResume = false;
    const giveUp: HelperGiveUp = {
      kind,
      at: new Date().toISOString(),
      attempts: kind === 'crash' ? this.crashRestarts : this.watchdogRestarts,
    };
    this.giveUp = giveUp;
    log.error('[camera] automatic restarts exhausted', {
      kind,
      attempts: giveUp.attempts,
      lastExitCode: this.lastExit?.code ?? null,
      lastSignal: this.lastExit?.signal ?? null,
      retryInMinutes: 15,
    });
    this.update({
      phase: 'degraded',
      runtimeWarning: this.giveUpWarning(giveUp),
      diagnostics: null,
    });
    const generation = this.giveUpRetryGeneration;
    this.giveUpTimer = setTimeout(() => {
      this.giveUpTimer = null;
      void this.retryAfterGiveUp(giveUp, generation);
    }, this.giveUpRetryMs);
  }

  private giveUpWarning(giveUp: HelperGiveUp): string {
    const time = this.formatRetryTime(new Date(Date.parse(giveUp.at) + this.giveUpRetryMs));
    return giveUp.kind === 'crash'
      ? `Camera monitoring stopped after several failed starts. ProcureMate will try again at ${time}. Choose Restart monitoring to try now.`
      : `Camera monitoring stopped responding and could not recover. ProcureMate will try again at ${time}. Choose Restart monitoring to try now.`;
  }

  private async retryAfterGiveUp(
    giveUp = this.giveUp,
    generation = this.giveUpRetryGeneration,
  ): Promise<void> {
    if (
      !giveUp ||
      this.giveUp !== giveUp ||
      generation !== this.giveUpRetryGeneration ||
      !this.desiredRunning ||
      this.stopping ||
      this.giveUpRetryQueued === giveUp
    )
      return;
    if (this.powerSuspended) {
      this.pendingRetryOnResume = true;
      return;
    }
    this.giveUpRetryQueued = giveUp;
    log.info('[camera] retrying after automatic restarts were exhausted', { kind: giveUp.kind });
    try {
      await this.restartInternal({
        reason: 'restart',
        fromGiveUpTimer: true,
        expectedGiveUp: giveUp,
        generation,
      });
    } catch (error) {
      log.error('[camera] retry after automatic restarts failed', error);
      if (
        this.desiredRunning &&
        this.giveUp === giveUp &&
        generation === this.giveUpRetryGeneration
      )
        this.enterGiveUp(giveUp.kind);
    } finally {
      if (this.giveUpRetryQueued === giveUp) this.giveUpRetryQueued = null;
    }
  }

  private startPolling(child: ChildProcess, token: string): void {
    this.stopPolling();
    void this.poll(child, token);
    this.pollTimer = setInterval(() => void this.poll(child, token), this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private async poll(child: ChildProcess, token: string): Promise<boolean> {
    try {
      if (this.child !== child || this.token !== token || !this.desiredRunning) return false;
      if (this.powerSyncPending) await this.syncPowerState(child, token);
      const snapshot = await this.requestState(this.port, '/desktop/state', token);
      if (this.child !== child || this.token !== token || !this.desiredRunning) return false;
      const now = Date.now();
      const next = summarizeRuntimeState(snapshot, this.restartCount, this.failureMemory, now);
      this.failureMemory = nextFailureMemory(next.diagnostics, this.failureMemory, now);
      const monitoringWorkerReady = snapshot.monitoring_worker_ready === true;
      const workerFault = safeString(snapshot.monitoring_fault);
      this.setLiveAgent(
        snapshot.paired === true &&
          !snapshot.authentication_required &&
          monitoringWorkerReady &&
          !workerFault &&
          isCameraIdentifier(snapshot.agent_id)
          ? snapshot.agent_id
          : null,
      );
      this.setEvidenceAgent(
        snapshot.paired === true &&
          !snapshot.authentication_required &&
          isCameraIdentifier(snapshot.agent_id)
          ? snapshot.agent_id
          : null,
      );
      const cameras = Array.isArray(snapshot.cameras) ? snapshot.cameras : [];
      const recognition = recognitionState(snapshot, configuredCameraCount(cameras));
      if (workerFault || !monitoringWorkerReady) {
        // A responsive control endpoint proves process ownership, not working
        // monitoring. The migration coordinator waits for this boundary before
        // retiring the legacy startup entry; it never reactivates that older
        // runtime if this replacement fails.
        //
        // The refined phase is applied in the SAME update as the snapshot.
        // Publishing `next` first announced "running" to the Cameras card and
        // the tray label on every poll of a worker that is still starting.
        this.healthyChild = null;
        // The runtime writes `monitoring_fault` for this surface, including
        // desktop-only variants, and it is usually the only actionable part
        // ("close the other Camera Helper window"). Never replace it with a
        // generic substitute the user cannot act on.
        this.noteUnhealthy(child, workerFault, next);
      } else if (!recognition.ready) {
        // Missing cloud configuration or bundled palms blocks recognition,
        // but a watchdog restart cannot repair provider settings. Wait for
        // the synchronizer and palm loader in this generation. A reported
        // fault is actionable; until then the runtime is starting.
        this.healthyChild = null;
        this.watchdogHealthySince = null;
        this.consecutiveUnhealthyPolls = 0;
        this.update({ ...next, runtimeWarning: recognition.fault });
      } else {
        this.update(next);
        this.healthyChild = child;
        this.resolveHealthWaiters();
        this.consecutiveUnhealthyPolls = 0;
        this.watchdogHealthySince ??= Date.now();
        if (
          (this.watchdogRestarts > 0 ||
            this.crashRestarts > 0 ||
            this.consecutiveCrashes > 0 ||
            this.giveUp?.kind === 'watchdog') &&
          Date.now() - this.watchdogHealthySince >= this.watchdogRecoveryMs
        ) {
          this.watchdogRestarts = 0;
          this.crashRestarts = 0;
          this.restartCount = 0;
          this.consecutiveCrashes = 0;
          if (this.giveUp?.kind === 'watchdog' && this.childExitKinds.get(child) === 'watchdog') {
            // A sustained recovery makes the scheduled watchdog replacement
            // unnecessary. Brief healthy polls still keep its retry deadline.
            this.clearGiveUpTimer();
            this.pendingRetryOnResume = false;
            this.giveUp = null;
            if (this.lastExit?.kind === 'watchdog') this.lastExit = null;
            this.childExitKinds.delete(child);
          }
        }
      }
      return true;
    } catch {
      if (this.child !== child || this.token !== token || !this.desiredRunning) return false;
      this.setLiveAgent(null);
      this.setEvidenceAgent(null);
      this.healthyChild = null;
      this.noteUnhealthy(child, 'Built-in camera monitoring stopped responding.', {
        diagnostics: null,
      });
      return false;
    }
  }

  /** `fault` is null while the worker simply has not started yet. */
  private noteUnhealthy(
    child: ChildProcess,
    fault: string | null,
    snapshot: Partial<CameraHelperStatus> = {},
  ): void {
    if (this.child !== child || !this.desiredRunning) return;
    this.watchdogHealthySince = null;
    this.consecutiveUnhealthyPolls += 1;
    // Use THIS poll's fault when the caller supplied one. `??` would fall back
    // to a stale fault from an earlier poll on a snapshot that just cleared it.
    const monitoringFault =
      'monitoringFault' in snapshot ? snapshot.monitoringFault : this.status.monitoringFault;
    if (this.giveUp) {
      this.update({
        ...snapshot,
        phase: 'degraded',
        runtimeWarning: this.giveUpWarning(this.giveUp),
        diagnostics: null,
      });
      return;
    }
    if (this.consecutiveUnhealthyPolls < this.unhealthyPollLimit) {
      // A worker still inside its grace polls is starting, not a problem.
      this.update({
        ...snapshot,
        phase: monitoringFault ? 'degraded' : 'starting',
        runtimeWarning: fault ?? monitoringFault ?? null,
      });
      return;
    }

    const message = fault ?? 'The camera monitoring worker is still starting.';

    if (this.watchdogRestarts >= this.maxWatchdogRestarts) {
      this.update(snapshot);
      this.childExitKinds.set(child, 'watchdog');
      this.lastExit = { kind: 'watchdog', code: child.exitCode, signal: child.signalCode };
      this.enterGiveUp('watchdog');
      return;
    }

    this.update({
      ...snapshot,
      phase: 'degraded',
      runtimeWarning: `${message} ProcureMate is restarting it automatically.`,
    });
    if (this.watchdogRestartQueued) return;
    this.watchdogRestartQueued = true;
    void this.enqueueLifecycle(async () => {
      if (
        this.child !== child ||
        !this.desiredRunning ||
        this.consecutiveUnhealthyPolls < this.unhealthyPollLimit
      ) {
        return;
      }
      this.watchdogRestarts += 1;
      this.restartCount += 1;
      this.stopping = true;
      this.childExitKinds.set(child, 'watchdog');
      this.lastExit = { kind: 'watchdog', code: child.exitCode, signal: child.signalCode };
      await this.stopChild('restart');
      this.stopping = false;
      if (!this.desiredRunning) return;
      this.consecutiveUnhealthyPolls = 0;
      this.update({
        phase: 'starting',
        restartCount: this.restartCount,
        runtimeWarning: 'ProcureMate is restarting built-in camera monitoring.',
      });
      this.spawnChild();
    })
      .catch((error: unknown) => {
        log.error('[camera] watchdog restart failed', error);
        this.update({
          phase: 'degraded',
          runtimeWarning:
            'Built-in camera monitoring could not recover automatically. Restart monitoring to retry.',
        });
      })
      .finally(() => {
        this.watchdogRestartQueued = false;
      });
  }

  private async stopChild(reason: HelperStopReason): Promise<void> {
    this.stopPolling();
    this.healthyChild = null;
    if (!this.child) return;
    const child = this.child;
    const token = this.token;
    const controlReady = this.controlReadyChild === child;
    const forceKillAt = Date.now() + this.shutdownGraceMs;
    this.clearReadinessWait();
    this.controlReadyChild = null;
    let closeListener: (() => void) | null = null;
    const closed = new Promise<void>((resolve) => {
      closeListener = () => resolve();
      child.once('close', closeListener);
    });
    if (!token || !controlReady) {
      try {
        child.kill();
      } catch (error) {
        log.error('[camera] unproved embedded runtime could not be terminated', error);
      }
    } else {
      try {
        await this.requestState(
          this.port,
          `/desktop/shutdown?reason=${encodeURIComponent(reason)}`,
          token,
          'POST',
          SHUTDOWN_CONTROL_TIMEOUT_MS,
        );
      } catch (error) {
        // A proof-gated child may already be draining even if the response is
        // delayed or lost. Preserve the full natural-exit grace period; only
        // the timer below is allowed to force-kill a trusted runtime.
        log.warn('[camera] shutdown acknowledgement was not received; waiting for drain', error);
      }
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let forcedCloseTimeout: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimeout);
        if (forcedCloseTimeout) clearTimeout(forcedCloseTimeout);
        resolve();
      };
      const remainingGraceMs = Math.max(0, forceKillAt - Date.now());
      const graceTimeout = setTimeout(() => {
        forcedCloseTimeout = setTimeout(() => {
          try {
            try {
              log.error('[camera] embedded runtime did not close after forced shutdown');
              child.stdout?.destroy();
            } catch (error) {
              log.error('[camera] embedded runtime readiness pipe could not be detached', error);
            }
            try {
              child.unref();
            } catch (error) {
              log.error('[camera] embedded runtime process handle could not be detached', error);
            }
          } finally {
            this.releaseChildOwnership(child);
            finish();
          }
        }, FORCED_SHUTDOWN_CLOSE_MS);
        // The actual forced kill takes precedence over the initiating watchdog
        // reason; give_up still records why automatic recovery was exhausted.
        this.childExitKinds.set(child, 'forced');
        this.lastExit = { kind: 'forced', code: child.exitCode, signal: 'SIGKILL' };
        try {
          child.kill('SIGKILL');
        } catch (error) {
          log.error('[camera] embedded runtime could not be force-killed', error);
        }
        try {
          child.stdout?.destroy();
        } catch (error) {
          log.error('[camera] embedded runtime readiness pipe could not be force-closed', error);
        }
      }, remainingGraceMs);
      void closed.then(finish);
    });
    if (closeListener) child.removeListener('close', closeListener);
    this.releaseChildOwnership(child);
  }

  private enqueueLifecycle<T>(operation: () => T | Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private clearGiveUpTimer(): void {
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.giveUpTimer = null;
    this.giveUpRetryGeneration += 1;
  }

  private resolveHealthWaiters(): void {
    const status = this.getStatus();
    for (const waiter of this.healthWaiters) {
      clearTimeout(waiter.timeout);
      waiter.resolve(status);
    }
    this.healthWaiters.clear();
  }

  private rejectHealthWaiters(error: Error): void {
    for (const waiter of this.healthWaiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    this.healthWaiters.clear();
  }

  private update(update: Partial<CameraHelperStatus>): void {
    const next: CameraHelperStatus = { ...this.status, ...update };
    // Every listener of this event costs a renderer IPC send and a full tray
    // context-menu rebuild. A quiet runtime polls every five seconds forever,
    // so publish only when something a person could notice actually moved;
    // `updatedAt` alone is not a change.
    const changed = (Object.keys(next) as (keyof CameraHelperStatus)[]).some(
      (key) =>
        key !== 'updatedAt' &&
        (key === 'diagnostics'
          ? !isDeepStrictEqual(next.diagnostics, this.status.diagnostics)
          : next[key] !== this.status[key]),
    );
    if (!changed) return;
    this.status = { ...next, updatedAt: new Date().toISOString() };
    this.emit('status', this.getStatus());
  }
}
