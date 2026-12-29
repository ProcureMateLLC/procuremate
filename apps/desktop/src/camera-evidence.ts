import { isCameraIdentifier, readLiveAccessResponse } from './camera-live-frames';
import type { CameraEvidencePair } from './contracts';

// Mirrors the Helper's evidence store (4 pairs per event, 2 MiB per image) and
// the event-id rule the cloud grant and the Helper's bridge both enforce.
export const EVIDENCE_MAX_PAIRS = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_GRANT_LENGTH = 4096;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_TIMEOUT_MS = 15_000;
// The review page shows one event and loads its pairs one at a time.
const MAX_CONCURRENT = 2;
const UNAVAILABLE: CameraEvidencePair = { state: 'unavailable' };
const MISSING: CameraEvidencePair = { state: 'missing' };

export function validEvidenceRequest(
  agentId: unknown,
  requestId: unknown,
  index: unknown,
): boolean {
  return (
    isCameraIdentifier(agentId) &&
    typeof requestId === 'string' &&
    REQUEST_ID.test(requestId) &&
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index >= 0 &&
    index < EVIDENCE_MAX_PAIRS
  );
}

export interface CameraEvidenceRuntime {
  agentId: string;
  generation: object;
}

interface Pending {
  controller: AbortController;
  result: Promise<CameraEvidencePair>;
}

/**
 * Reads one saved before/after pair from this computer's own Helper.
 *
 * The renderer supplies only a Helper ID, an event ID and a pair index. The
 * cloud grant and the Helper's event session stay in this process; only bounded
 * JPEG data URLs or a state go back. The Helper re-verifies the grant with the
 * cloud and refuses one for another Helper or workspace.
 */
export class CameraEvidence {
  private epoch = 0;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly deps: {
      getRuntime(): CameraEvidenceRuntime | null;
      authorize(agentId: string, requestId: string, signal: AbortSignal): Promise<unknown>;
      read(path: string, signal: AbortSignal, body?: object): Promise<Response>;
    },
  ) {}

  invalidate(): void {
    this.epoch++;
    for (const { controller } of this.pending.values()) controller.abort();
    // Forget them now, so a request made right after a reset starts fresh
    // instead of sharing a read that is already cancelled.
    this.pending.clear();
  }

  getPair(agentId: string, requestId: string, index: number): Promise<CameraEvidencePair> {
    if (!validEvidenceRequest(agentId, requestId, index)) return Promise.resolve(UNAVAILABLE);
    // Only Desktop's own paired Helper is asked: with none running, nothing on
    // the bridge port is contacted. A grant redeems only with that Helper's own
    // cloud credential, so it is useless to any other listener.
    const runtime = this.deps.getRuntime();
    if (!runtime || !isCameraIdentifier(runtime.agentId)) return Promise.resolve(UNAVAILABLE);
    const key = `${agentId.toLowerCase()}/${requestId}/${index}`;
    const existing = this.pending.get(key);
    if (existing) return existing.result;
    // The newest request wins a busy slot: a person moving between events must
    // not land on one refused because earlier reads are still running.
    const oldest =
      this.pending.size >= MAX_CONCURRENT ? this.pending.keys().next().value : undefined;
    if (oldest !== undefined) {
      this.pending.get(oldest)?.controller.abort();
      this.pending.delete(oldest);
    }

    const controller = new AbortController();
    const { signal } = controller;
    const epoch = this.epoch;
    const current = () => {
      const next = this.deps.getRuntime();
      return (
        !signal.aborted &&
        epoch === this.epoch &&
        next?.generation === runtime.generation &&
        next.agentId === runtime.agentId
      );
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<CameraEvidencePair>((resolve) => {
      signal.addEventListener('abort', () => resolve(UNAVAILABLE), { once: true });
      timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    });
    const work = async (): Promise<CameraEvidencePair> => {
      try {
        const grant = await this.deps.authorize(agentId, requestId, signal);
        if (
          !current() ||
          !isRecord(grant) ||
          grant.ok !== true ||
          !isRecord(grant.data) ||
          !boundedToken(grant.data.assertion)
        )
          return UNAVAILABLE;
        const exchange = await readLiveAccessResponse(
          await this.deps.read('/evidence-authorize', signal, {
            assertion: grant.data.assertion,
            agent_request_id: requestId,
          }),
          signal,
        );
        if (
          !current() ||
          !isRecord(exchange) ||
          exchange.ok !== true ||
          !boundedToken(exchange.session)
        )
          return UNAVAILABLE;
        const suffix = `?session=${encodeURIComponent(exchange.session)}`;
        const base = `/evidence/${requestId}`;
        const meta = await readLiveAccessResponse(
          await this.deps.read(`${base}/meta${suffix}`, signal),
          signal,
        );
        if (
          !current() ||
          !isRecord(meta) ||
          meta.ok !== true ||
          typeof meta.pairs !== 'number' ||
          !Number.isInteger(meta.pairs) ||
          meta.pairs < 0 ||
          meta.pairs > EVIDENCE_MAX_PAIRS
        )
          return UNAVAILABLE;
        if (index >= meta.pairs) return MISSING;
        const pictures = await Promise.all(
          (['before', 'after'] as const).map(async (side) => {
            const response = await this.deps.read(`${base}/${index}/${side}.jpg${suffix}`, signal);
            if (response.status === 404) {
              await response.body?.cancel().catch(() => undefined);
              return null;
            }
            return readJpeg(response, signal);
          }),
        );
        if (!current()) return UNAVAILABLE;
        const [before, after] = pictures;
        if (!before || !after) return MISSING;
        return { state: 'ready', pairs: meta.pairs, before, after };
      } catch {
        // Failures stay silent: messages can carry the event session in a URL.
        return UNAVAILABLE;
      }
    };
    const result = Promise.race([work(), cancelled]).finally(() => {
      clearTimeout(timer);
      controller.abort();
      if (this.pending.get(key)?.result === result) this.pending.delete(key);
    });
    this.pending.set(key, { controller, result });
    return result;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_GRANT_LENGTH;
}

async function readJpeg(response: Response, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (
    !response.ok ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0]?.trim() !== 'image/jpeg' ||
    !(declared <= MAX_IMAGE_BYTES)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Picture unavailable');
  }
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (!signal.aborted) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_IMAGE_BYTES) throw new Error('Picture exceeded its limit');
      chunks.push(part.value);
    }
    const bytes = Buffer.concat(chunks);
    if (signal.aborted || bytes[0] !== 0xff || bytes[1] !== 0xd8)
      throw new Error('Invalid picture');
    return `data:image/jpeg;base64,${bytes.toString('base64')}`;
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
