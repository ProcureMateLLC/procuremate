import { z } from 'zod';

import { isApiProblem } from '../../lib/api/envelope';
import {
  PhoneSetupProblem,
  phoneSetupMessage,
  type phoneSetupLocal,
} from '../../lib/api/phone-camera-local';
import {
  isPrivateCameraAddress,
  watchedAreaSchema,
  type phoneSetupCloud,
  type SetupReceipt,
  type SetupRequest,
  type WatchedArea,
} from '../../lib/api/phone-camera-setup';
import type { SetupStore } from './setup-store';

const localCameraSchema = z
  .object({
    id: z.string().uuid(),
    key: z.string().min(1).max(512),
    ip: z.string().refine(isPrivateCameraAddress),
    brand: z.string().nullable(),
    model: z.string().nullable(),
    needs_credentials: z.boolean(),
  })
  .strict();
export type SetupCamera = z.infer<typeof localCameraSchema>;
const camerasSchema = z.object({ cameras: z.array(localCameraSchema).max(250) }).strict();
const loginSchema = z
  .object({
    ok: z.boolean(),
    preview_started: z.boolean(),
    error: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict();

export interface SetupDependencies {
  cloud: typeof phoneSetupCloud;
  local: typeof phoneSetupLocal;
  store: SetupStore;
  request(agentId: string): SetupRequest;
  wait(signal: AbortSignal): Promise<void>;
}

export type SetupState = Readonly<{
  stage: 'idle' | 'connecting' | 'camera' | 'preview' | 'saved' | 'stopped';
  busy: boolean;
  error: string | null;
  frame: string | null;
  frameRevision: number;
  cameras: SetupCamera[];
  selected: SetupCamera | null;
}>;

/** Setup is a temporary local connection, not a durable inventory/capture queue. */
export class SetupController {
  private state: SetupState = {
    stage: 'idle',
    busy: false,
    error: null,
    frame: null,
    frameRevision: 0,
    cameras: [],
    selected: null,
  };
  private listeners = new Set<() => void>();
  private generation = 0;
  private abort = new AbortController();
  private receipt: SetupReceipt | null = null;
  private token: string | null = null;
  private localHandle: string | null = null;
  private lastAgent: string | null = null;
  private commitAttempt: { roomId: string; box: WatchedArea; cameraId: string } | null = null;

  constructor(private readonly deps: SetupDependencies) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private patch(value: Partial<SetupState>) {
    this.state = { ...this.state, ...value };
    this.listeners.forEach((listener) => listener());
  }
  private ensure(generation: number) {
    if (generation !== this.generation || this.abort.signal.aborted)
      throw new PhoneSetupProblem('setup_expired');
  }
  private async run(action: (generation: number) => Promise<void>) {
    if (this.state.busy) return;
    const generation = this.generation;
    this.patch({ busy: true, error: null });
    try {
      await action(generation);
    } catch (error) {
      if (generation === this.generation)
        this.patch({
          frame: null,
          error: isApiProblem(error) ? error.message : phoneSetupMessage(error),
        });
    } finally {
      if (generation === this.generation) this.patch({ busy: false });
    }
  }

  async start(agentId: string) {
    if (this.state.busy) return;
    if (this.localHandle) void this.deps.local.close(this.localHandle).catch(() => undefined);
    this.localHandle = null;
    this.token = null;
    this.generation += 1;
    this.abort.abort();
    this.abort = new AbortController();
    this.lastAgent = agentId;
    this.patch({ stage: 'connecting', frame: null });
    await this.run(async (generation) => {
      const previous = await this.deps.store.read();
      this.ensure(generation);
      if (previous && previous.request.agent_id !== agentId)
        throw new PhoneSetupProblem('another_computer');
      const request = previous?.request ?? this.deps.request(agentId);
      await this.deps.store.write(previous ?? { request, expiresAt: Date.now() + 300_000 });
      this.ensure(generation);
      const started = await this.deps.cloud.start(request, this.abort.signal);
      this.ensure(generation);
      if (started.session.agent_id !== agentId) throw new PhoneSetupProblem('invalid_response');
      this.receipt = started.session;
      if (this.receipt.state === 'committed') {
        await this.saved(generation);
        return;
      }
      if (['expired', 'revoked'].includes(this.receipt.state)) {
        await this.deps.store.clear();
        throw new PhoneSetupProblem('setup_expired');
      }
      // A prepared operation interrupted before commit must be checked first.
      // Reopening never replays an old frame or silently grants monitoring consent.
      if (this.receipt.state === 'prepared') throw new PhoneSetupProblem('prepared_restart');
      for (let attempt = 0; this.receipt.state === 'armed' && attempt < 20; attempt += 1) {
        await this.deps.wait(this.abort.signal);
        this.ensure(generation);
        const receipt = await this.deps.cloud.read(this.receipt.id, this.abort.signal);
        this.ensure(generation);
        if (receipt.id !== started.session.id || receipt.agent_id !== agentId)
          throw new PhoneSetupProblem('invalid_response');
        this.receipt = receipt;
      }
      if (!['ready', 'authorized'].includes(this.receipt.state) || !this.receipt.endpoint)
        throw new PhoneSetupProblem('local_connection_unavailable');
      const handle = await this.deps.local.open(this.receipt);
      try {
        this.ensure(generation);
      } catch (error) {
        await this.deps.local.close(handle);
        throw error;
      }
      this.localHandle = handle;
      const authorization = z
        .object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
        .strict()
        .parse(
          await this.deps.local.request(
            handle,
            'authorize',
            {
              assertion: started.assertion,
              client_nonce: request.nonce,
            },
            null,
          ),
        );
      this.ensure(generation);
      this.token = authorization.token;
      await this.loadCameras(generation);
      this.patch({ stage: 'camera', selected: null });
    });
  }

  private async local(
    operation: Parameters<typeof phoneSetupLocal.request>[1],
    body: object,
    generation: number,
  ) {
    this.ensure(generation);
    if (!this.receipt || !this.token || !this.localHandle)
      throw new PhoneSetupProblem('setup_expired');
    const result = await this.deps.local.request(this.localHandle, operation, body, this.token);
    this.ensure(generation);
    return result;
  }
  private async loadCameras(generation: number) {
    const result = camerasSchema.parse(await this.local('cameras', {}, generation));
    this.patch({ cameras: result.cameras });
  }
  async scan(host?: string) {
    await this.run(async (generation) => {
      if (host && !isPrivateCameraAddress(host))
        throw new PhoneSetupProblem('invalid_camera_address');
      await this.local('scan', host ? { host } : {}, generation);
      await this.deps.wait(this.abort.signal);
      await this.loadCameras(generation);
    });
  }
  async refreshCameras() {
    await this.run((generation) => this.loadCameras(generation));
  }

  async checkLogin(camera: SetupCamera, username: string, password: string) {
    await this.run(async (generation) => {
      if (!this.state.cameras.some((value) => value.id === camera.id && value.key === camera.key))
        throw new PhoneSetupProblem('invalid_response');
      this.patch({ selected: camera, frame: null });
      const result = loginSchema.parse(
        await this.local('credentials', { key: camera.key, username, password }, generation),
      );
      if (!result.ok || !result.preview_started)
        throw new PhoneSetupProblem(result.reason ?? 'camera_login_unavailable');
      await this.preview(generation);
      this.patch({ stage: 'preview' });
    });
  }
  private async preview(generation: number) {
    const camera = this.state.selected;
    if (!camera) throw new PhoneSetupProblem('fresh_preview_required');
    const result = await this.local('preview', { key: camera.key }, generation);
    if (typeof result !== 'string' || !result.startsWith('data:image/jpeg;base64,'))
      throw new PhoneSetupProblem('fresh_preview_required');
    this.patch({ frame: result, frameRevision: this.state.frameRevision + 1 });
  }
  expirePreview(revision: number) {
    if (revision === this.state.frameRevision) this.patch({ frame: null });
  }
  async refreshPreview() {
    await this.run((generation) => this.preview(generation));
  }

  private async saved(generation: number) {
    this.ensure(generation);
    const handle = this.localHandle;
    this.patch({ stage: 'saved', frame: null, selected: null, cameras: [] });
    this.token = null;
    this.commitAttempt = null;
    this.localHandle = null;
    if (handle) await this.deps.local.close(handle);
    await this.deps.store.clear();
  }
  async save(roomId: string, value: WatchedArea) {
    if (this.state.stage !== 'preview') return;
    await this.run(async (generation) => {
      const box = watchedAreaSchema.parse(value);
      const receipt = this.receipt;
      const camera = this.state.selected;
      if (!receipt || !camera) throw new PhoneSetupProblem('fresh_preview_required');
      const expected = { roomId, box, cameraId: camera.id };
      if (this.commitAttempt) {
        const current = await this.deps.cloud.read(receipt.id, this.abort.signal);
        this.ensure(generation);
        if (current.state === 'committed') {
          this.confirm(current, expected);
          await this.saved(generation);
          return;
        }
        if (JSON.stringify(expected) !== JSON.stringify(this.commitAttempt))
          throw new PhoneSetupProblem('prepared_restart');
      }
      await this.preview(generation);
      await this.local(
        'prepare',
        { key: camera.key, room_id: roomId, monitoring_box: box },
        generation,
      );
      this.commitAttempt = expected;
      let result: SetupReceipt;
      try {
        result = await this.deps.cloud.commit(receipt.id, this.abort.signal);
      } catch (error) {
        this.ensure(generation);
        const recovered = await this.deps.cloud.read(receipt.id, this.abort.signal);
        this.ensure(generation);
        if (recovered.state !== 'committed') throw error;
        result = recovered;
      }
      this.ensure(generation);
      this.confirm(result, expected);
      await this.saved(generation);
    });
  }
  private confirm(
    result: SetupReceipt,
    expected: { cameraId: string; roomId: string; box: WatchedArea },
  ) {
    if (
      result.id !== this.receipt?.id ||
      result.agent_id !== this.receipt.agent_id ||
      result.state !== 'committed' ||
      result.committed_camera_id !== expected.cameraId ||
      result.prepared?.camera_id !== expected.cameraId ||
      result.prepared.room_id !== expected.roomId ||
      JSON.stringify(result.prepared.monitoring_box) !== JSON.stringify(expected.box)
    )
      throw new PhoneSetupProblem('invalid_response');
    this.receipt = result;
  }

  pause() {
    this.generation += 1;
    this.abort.abort();
    this.token = null;
    this.patch({
      stage: this.state.stage === 'saved' ? 'saved' : 'stopped',
      busy: false,
      frame: null,
    });
    if (this.localHandle) void this.deps.local.close(this.localHandle).catch(() => undefined);
    this.localHandle = null;
  }
  async restart() {
    if (this.state.busy) return;
    const id = this.receipt?.id;
    const owner = this.receipt?.agent_id;
    const agent = this.lastAgent;
    this.pause();
    this.abort = new AbortController();
    const restarting = this.generation;
    let ready = false;
    await this.run(async (generation) => {
      if (id) {
        const result = await this.deps.cloud.revoke(id);
        this.ensure(generation);
        if (result.id !== id || result.agent_id !== owner)
          throw new PhoneSetupProblem('invalid_response');
        // A save may have reached the server even though its reply was lost.
        // Revocation returns that receipt; never start a second setup in its place.
        if (result.state === 'committed') {
          this.receipt = result;
          await this.saved(generation);
          return;
        }
      }
      await this.deps.store.clear();
      this.ensure(generation);
      this.receipt = null;
      this.commitAttempt = null;
      ready = true;
    });
    if (ready && restarting === this.generation && agent) await this.start(agent);
  }
  async cancel() {
    this.pause();
    if (this.receipt && this.receipt.state !== 'committed') {
      try {
        await this.deps.cloud.revoke(this.receipt.id);
        await this.deps.store.clear();
      } catch {
        /* Expiry closes a session if cloud cancellation is unavailable. */
      }
    }
  }
}
