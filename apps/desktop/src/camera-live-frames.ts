import log from 'electron-log';
import type { CameraLiveFrame } from './contracts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_TTL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_FRAMES = 6;
const MAX_FRAME_DATA_URL_LENGTH = Math.ceil((2 * 1024 * 1024) / 3) * 4 + 32;
// An outage is logged once it lasts this long, again on this cadence, and when it ends.
const OUTAGE_LOG_AFTER_MS = 10_000;
const OUTAGE_REPEAT_MS = 10 * 60_000;
// A page that stopped asking (hidden or closed) saw no outage in the meantime.
const OUTAGE_GAP_MS = 30_000;

/** Why a camera has no live picture: logged for diagnosis, never sent to the page. */
export type LiveFrameMiss =
  | 'runtime_not_ready'
  | 'too_many_cameras'
  | 'access_failed'
  | 'not_authorized'
  | 'timed_out'
  | 'bridge_error'
  | 'invalid_frame'
  | 'helper_starting'
  | 'helper_offline'
  | 'helper_unavailable';

interface Outage {
  since: number;
  last: number;
  loggedAt: number | null;
  reasons: Set<LiveFrameMiss>;
}

export function isCameraIdentifier(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export interface CameraFrameSource {
  agentId: string;
  generation: object;
  readFrame(cameraId: string, signal: AbortSignal): Promise<CameraLiveFrame>;
}

interface Access {
  generation: object;
  agentId: string;
  expiresAt: number;
  /** Null when the cloud check itself failed, not when it excludes a camera. */
  cameras: Promise<ReadonlySet<string> | null>;
}

/** The renderer receives pictures, never the Helper token or a reusable cloud grant. */
export class CameraLiveFrames {
  private epoch = 0;
  private access: Access | null = null;
  private readonly controllers = new Set<AbortController>();
  private readonly pending = new Map<string, Promise<CameraLiveFrame>>();
  private readonly outages = new Map<string, Outage>();
  // Only a camera that showed a picture in this run can lose it. Another computer's
  // camera, or one this computer never reached, answers the same way every time.
  private readonly shown = new Set<string>();

  constructor(
    private readonly deps: {
      getRuntime(): CameraFrameSource | null;
      authorize(agentId: string, signal: AbortSignal): Promise<unknown>;
    },
  ) {}

  invalidate(): void {
    this.epoch++;
    this.access = null;
    for (const controller of this.controllers) controller.abort();
  }

  getFrame(cameraId: string): Promise<CameraLiveFrame> {
    const unavailable: CameraLiveFrame = { cameraId, state: 'unavailable' };
    if (!isCameraIdentifier(cameraId)) return Promise.resolve(unavailable);
    const runtime = this.deps.getRuntime();
    if (!runtime || !UUID.test(runtime.agentId))
      return Promise.resolve(this.miss(cameraId, 'runtime_not_ready', unavailable));
    const { generation, agentId } = runtime;
    if (this.access && (this.access.generation !== generation || this.access.agentId !== agentId)) {
      this.invalidate();
    }
    const existing = this.pending.get(cameraId);
    if (existing) return existing;
    if (this.pending.size >= MAX_CONCURRENT_FRAMES)
      return Promise.resolve(this.miss(cameraId, 'too_many_cameras', unavailable));
    const epoch = this.epoch;
    const current = () => {
      const next = this.deps.getRuntime();
      return this.epoch === epoch && next?.generation === generation && next.agentId === agentId;
    };
    const controller = new AbortController();
    this.controllers.add(controller);
    let timer: ReturnType<typeof setTimeout>;
    const cancelled = new Promise<CameraLiveFrame>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(unavailable), { once: true });
      timer = setTimeout(() => {
        resolve(this.miss(cameraId, 'timed_out', { cameraId, state: 'offline' }));
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
    });
    // A cancelled read (reset or new runtime) is not an outage; every other answer is noted.
    const work = async (): Promise<CameraLiveFrame> => {
      try {
        if (!this.access || this.access.expiresAt <= Date.now()) {
          const cameras = this.authorizedCameras(agentId, epoch);
          this.access = { generation, agentId, cameras, expiresAt: Date.now() + ACCESS_TTL_MS };
        }
        const cameras = await this.access.cameras;
        if (!current() || controller.signal.aborted) return unavailable;
        if (!cameras) return this.miss(cameraId, 'access_failed', unavailable);
        if (!cameras.has(cameraId)) return this.miss(cameraId, 'not_authorized', unavailable);
        const frame = await runtime.readFrame(cameraId, controller.signal);
        if (!current() || controller.signal.aborted) return unavailable;
        if (!validLiveFrame(frame, cameraId))
          return this.miss(cameraId, 'invalid_frame', { cameraId, state: 'offline' });
        if (frame.state !== 'live') return this.miss(cameraId, `helper_${frame.state}`, frame);
        this.note(cameraId, null);
        return frame;
      } catch {
        // The deadline's own abort already answered as timed_out.
        return current() && !controller.signal.aborted
          ? this.miss(cameraId, 'bridge_error', { cameraId, state: 'offline' })
          : unavailable;
      }
    };
    const result = Promise.race([work(), cancelled]).finally(() => {
      clearTimeout(timer);
      this.controllers.delete(controller);
      if (this.pending.get(cameraId) === result) this.pending.delete(cameraId);
    });
    this.pending.set(cameraId, result);
    return result;
  }

  private miss(cameraId: string, reason: LiveFrameMiss, frame: CameraLiveFrame): CameraLiveFrame {
    this.note(cameraId, reason);
    return frame;
  }

  /** Two lines per outage: once it lasts (repeated while it does), and when it ends. */
  private note(cameraId: string, reason: LiveFrameMiss | null): void {
    if (!reason) this.shown.add(cameraId);
    else if (!this.shown.has(cameraId)) return;
    const now = Date.now();
    let outage = this.outages.get(cameraId);
    if (outage && now - outage.last > OUTAGE_GAP_MS) outage = undefined;
    if (!reason) {
      if (outage?.loggedAt != null)
        log.info(
          `[camera] live view ${cameraId}: fresh pictures again after ${seconds(now - outage.since)} s (${[...outage.reasons].join(', ')})`,
        );
      this.outages.delete(cameraId);
      return;
    }
    outage ??= { since: now, last: now, loggedAt: null, reasons: new Set() };
    outage.last = now;
    outage.reasons.add(reason);
    this.outages.set(cameraId, outage);
    if (
      now - outage.since >= OUTAGE_LOG_AFTER_MS &&
      (outage.loggedAt === null || now - outage.loggedAt >= OUTAGE_REPEAT_MS)
    ) {
      outage.loggedAt = now;
      log.warn(
        `[camera] live view ${cameraId}: no fresh picture for ${seconds(now - outage.since)} s (${[...outage.reasons].join(', ')})`,
      );
    }
  }

  private async authorizedCameras(
    agentId: string,
    epoch: number,
  ): Promise<ReadonlySet<string> | null> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const cancelled = new Promise<null>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      const response = await Promise.race([
        this.deps.authorize(agentId, controller.signal),
        cancelled,
      ]);
      if (
        this.epoch !== epoch ||
        controller.signal.aborted ||
        !isRecord(response) ||
        response.ok !== true
      )
        return null;
      const data = response.data;
      if (
        !isRecord(data) ||
        data.agentId !== agentId ||
        !Array.isArray(data.cameraIds) ||
        data.cameraIds.length > 250 ||
        !data.cameraIds.every((id) => typeof id === 'string' && UUID.test(id))
      )
        return null;
      return new Set(data.cameraIds as string[]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }
}

function seconds(ms: number): number {
  return Math.round(ms / 1_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validLiveFrame(value: unknown, cameraId: string): value is CameraLiveFrame {
  if (!isRecord(value) || value.cameraId !== cameraId) return false;
  if (value.state !== 'live')
    return ['starting', 'offline', 'unavailable'].includes(String(value.state));
  if (
    typeof value.capturedAt !== 'string' ||
    typeof value.dataUrl !== 'string' ||
    value.dataUrl.length > MAX_FRAME_DATA_URL_LENGTH ||
    !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value.dataUrl)
  )
    return false;
  const age = Date.now() - Date.parse(value.capturedAt);
  return Number.isFinite(age) && age >= -1_000 && age < 5_000;
}

/** Read only bounded metadata; cancel both oversized and stalled cloud replies. */
export async function readLiveAccessResponse(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.ok || !response.body || signal.aborted)
    throw new Error('Camera access unavailable');
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (!signal.aborted) {
      const part = await reader.read();
      if (signal.aborted) break;
      if (part.done) return JSON.parse(text + decoder.decode()) as unknown;
      bytes += part.value.byteLength;
      if (bytes > 32 * 1024) {
        cancel();
        throw new Error('Camera access response exceeded its limit');
      }
      text += decoder.decode(part.value, { stream: true });
    }
    throw new Error('Camera access cancelled');
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
