import {
  buildMobileShelfUploadObjectName,
  buildMobileShelfUploadReplayId,
  parseMobileShelfUploadReplayId,
} from '@procuremate/shared-types';
import { z } from 'zod';

import type { CaptureUploadInput } from '../api/upload';
import type { Connectivity } from '../device/network';
import type { MobileProductQueryScope } from '../query/query-key';
import { assertCaptureId, assertCaptureScope } from './capture-validation';

const STORAGE_VERSION = 3;
const STORAGE_PREFIX = '@procuremate/capture-queue:v1';
const MAX_AUTO_ATTEMPTS = 8;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

export const CAPTURE_QUEUE_MAX_RECORDS = 20;
export const CAPTURE_QUEUE_MAX_MANAGED_BYTES = 64 * 1024 * 1024;

const captureContextSchema = z
  .object({
    kind: z.literal('capture_analysis'),
    roomId: z.uuid(),
    source: z.enum(['camera', 'photo_library']),
  })
  .strict();

const confirmedCountSchema = z
  .object({
    roomId: z.uuid(),
    requestId: z.string().min(1),
    // Preserve confirmed work queued by an older installed app.
    engine: z.enum(['roboflow', 'claude']),
    items: z
      .array(
        z
          .object({
            key: z.string().min(1),
            name: z.string().min(1),
            unit: z.string(),
            quantity: z.number().int().nonnegative().max(2_147_483_647),
            inventoryItemId: z.uuid(),
            codes: z.array(z.string()),
            countConfidence: z.enum(['high', 'low']),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type ConfirmedCaptureCount = z.infer<typeof confirmedCountSchema>;

const rawRecordSchema = z
  .object({
    attempts: z.number().int().nonnegative(),
    byteSize: z.number().int().positive(),
    cleanupAttempts: z.number().int().nonnegative().default(0),
    context: captureContextSchema,
    confirmedCount: confirmedCountSchema.optional(),
    createdAt: z.number().int().nonnegative(),
    fileName: z.literal('capture.jpg'),
    id: z.string(),
    idempotencyKey: z.string(),
    mime: z.literal('image/jpeg'),
    nextRetryAt: z.number().int().nonnegative().nullable(),
    organizationId: z.string(),
    privateFilePath: z.string().min(1),
    remoteBucket: z.string().nullable().default(null),
    remoteKey: z.string().nullable().default(null),
    status: z.enum([
      'pending',
      'uploading',
      'retry_wait',
      'failed',
      'uploaded_cleanup_pending',
      'uploaded_pending_analysis',
      'cleanup_pending',
    ]),
    userId: z.string(),
  })
  .strict();

export type CaptureContext = z.infer<typeof captureContextSchema>;
export type CaptureQueueRecord = z.infer<typeof rawRecordSchema>;

export interface CaptureQueueStorage {
  getItem(key: string): Promise<string | null>;
  removeItem(key: string): Promise<void>;
  setItem(key: string, value: string): Promise<void>;
}

export interface CaptureFileStore {
  isManaged(privateFilePath: string, scope: MobileProductQueryScope): boolean;
  persist(
    input: Readonly<{
      id: string;
      mime: 'image/jpeg';
      scope: MobileProductQueryScope;
      sourceFilePath: string;
      preserveSource?: boolean;
    }>,
  ): Promise<Readonly<{ byteSize: number; privateFilePath: string }>>;
  purgeScope(scope: MobileProductQueryScope): Promise<void>;
  remove(privateFilePath: string, scope: MobileProductQueryScope): Promise<void>;
}

type CaptureQueueDependencies = Readonly<{
  createId: () => string;
  files: CaptureFileStore;
  now: () => number;
  storage: CaptureQueueStorage;
  uploadCapture: (input: CaptureUploadInput) => Promise<Readonly<{ bucket: string; key: string }>>;
}>;

export class CaptureQueueOverflowError extends Error {
  readonly code = 'capture_queue_full' as const;

  constructor() {
    super('Capture queue is full. Retry or discard a waiting capture.');
    this.name = 'CaptureQueueOverflowError';
  }
}

export function createCaptureQueue({
  createId,
  files,
  now,
  storage,
  uploadCapture,
}: CaptureQueueDependencies) {
  let operationTail: Promise<void> = Promise.resolve();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (scope: MobileProductQueryScope) => {
    for (const listener of listeners.get(storageKey(scope)) ?? []) listener();
  };
  let activeUpload:
    Readonly<{ controller: AbortController; organizationId: string; userId: string }> | undefined;
  const serialize = <Result>(operation: () => Promise<Result>) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const save = async (
    scope: MobileProductQueryScope,
    records: readonly CaptureQueueRecord[],
  ): Promise<void> => {
    const key = storageKey(scope);
    if (records.length === 0) {
      await storage.removeItem(key);
      return;
    }
    await storage.setItem(key, JSON.stringify({ storageVersion: STORAGE_VERSION, records }));
  };

  const dropCorruptFile = async (value: unknown, scope: MobileProductQueryScope) => {
    if (typeof value !== 'object' || value === null || !('privateFilePath' in value)) return;
    const privateFilePath = value.privateFilePath;
    if (typeof privateFilePath !== 'string' || !files.isManaged(privateFilePath, scope)) return;
    try {
      await files.remove(privateFilePath, scope);
    } catch {
      // Exact-scope purge owns any physically undeletable orphan at sign-out.
    }
  };

  const load = async (scope: MobileProductQueryScope): Promise<CaptureQueueRecord[]> => {
    assertCaptureScope(scope);
    const key = storageKey(scope);
    const raw = await storage.getItem(key);
    if (raw === null) return [];
    const decoded = parseJson(raw);
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      !('records' in decoded) ||
      !Array.isArray(decoded.records)
    ) {
      await storage.removeItem(key);
      return [];
    }

    const records: CaptureQueueRecord[] = [];
    const corruptValues: unknown[] = [];
    let changed = !('storageVersion' in decoded) || decoded.storageVersion !== STORAGE_VERSION;
    for (const value of decoded.records) {
      const parsed = rawRecordSchema.safeParse(value);
      const normalized = parsed.success ? normalizeRecord(parsed.data, scope, files, now()) : null;
      if (normalized === null) {
        changed = true;
        corruptValues.push(value);
        continue;
      }
      if (JSON.stringify(normalized) !== JSON.stringify(value)) changed = true;
      records.push(normalized);
    }
    const validPaths = new Set(records.map((record) => record.privateFilePath));
    for (const value of corruptValues) {
      const candidate =
        typeof value === 'object' && value !== null && 'privateFilePath' in value
          ? value.privateFilePath
          : null;
      if (typeof candidate !== 'string' || !validPaths.has(candidate)) {
        await dropCorruptFile(value, scope);
      }
    }
    if (changed) await save(scope, records);
    return records;
  };

  // Persist terminal intent before deleting bytes. A crash or busy file resumes
  // cleanup, never upload/analysis. Older apps drop this unknown terminal state
  // and clean its managed file; unfinished legacy readings remain readable.
  const cleanRecord = async (
    scope: MobileProductQueryScope,
    records: CaptureQueueRecord[],
    index: number,
  ) => {
    const record = records[index]!;
    try {
      await files.remove(record.privateFilePath, scope);
    } catch {
      const cleanupAttempts = record.cleanupAttempts + 1;
      records[index] = {
        ...record,
        cleanupAttempts,
        nextRetryAt: now() + retryDelay(cleanupAttempts),
      };
      await save(scope, records);
      return false;
    }
    records.splice(index, 1);
    await save(scope, records);
    return true;
  };

  const finishRecord = async (
    scope: MobileProductQueryScope,
    records: CaptureQueueRecord[],
    index: number,
  ) => {
    records[index] = { ...records[index]!, status: 'cleanup_pending', nextRetryAt: now() };
    await save(scope, records);
    try {
      await cleanRecord(scope, records, index);
    } finally {
      notify(scope);
    }
    return true;
  };

  const queue = {
    subscribe(scope: MobileProductQueryScope, listener: () => void) {
      const key = storageKey(scope);
      const scoped = listeners.get(key) ?? new Set<() => void>();
      scoped.add(listener);
      listeners.set(key, scoped);
      return () => {
        scoped.delete(listener);
        if (scoped.size === 0) listeners.delete(key);
      };
    },
    enqueue(
      input: Readonly<{
        context: CaptureContext;
        mime: 'image/jpeg';
        scope: MobileProductQueryScope;
        sourceFilePath: string;
        preserveSource?: boolean;
      }>,
    ) {
      return serialize(async () => {
        assertCaptureScope(input.scope);
        const context = captureContextSchema.parse(input.context);
        if (input.mime !== 'image/jpeg' || input.sourceFilePath.trim() === '') {
          throw new Error('Capture queue accepts only normalized analysis images');
        }
        const records = await load(input.scope);
        if (records.length >= CAPTURE_QUEUE_MAX_RECORDS) throw new CaptureQueueOverflowError();

        const id = createId();
        assertCaptureId(id);
        const persisted = await files.persist({
          id,
          mime: input.mime,
          scope: input.scope,
          sourceFilePath: input.sourceFilePath,
          ...(input.preserveSource ? { preserveSource: true } : {}),
        });
        if (managedBytes(records) + persisted.byteSize > CAPTURE_QUEUE_MAX_MANAGED_BYTES) {
          await files.remove(persisted.privateFilePath, input.scope);
          throw new CaptureQueueOverflowError();
        }

        const replayNonce = createId();
        assertCaptureId(replayNonce);
        const record: CaptureQueueRecord = {
          attempts: 0,
          byteSize: persisted.byteSize,
          cleanupAttempts: 0,
          context,
          createdAt: now(),
          fileName: 'capture.jpg',
          id,
          idempotencyKey: buildMobileShelfUploadReplayId(replayNonce, persisted.byteSize),
          mime: input.mime,
          nextRetryAt: now(),
          organizationId: input.scope.organizationId,
          privateFilePath: persisted.privateFilePath,
          remoteBucket: null,
          remoteKey: null,
          status: 'pending',
          userId: input.scope.userId,
        };
        try {
          await save(input.scope, [...records, record]);
        } catch (error) {
          await files.remove(persisted.privateFilePath, input.scope);
          throw error;
        }
        notify(input.scope);
        return record;
      });
    },

    inspect(scope: MobileProductQueryScope) {
      return serialize(() => load(scope));
    },

    recover(scope: MobileProductQueryScope) {
      return serialize(() => load(scope));
    },

    processDue(scope: MobileProductQueryScope, connectivity: Connectivity['status']) {
      return serialize(async () => {
        assertCaptureScope(scope);
        const records = await load(scope);
        let index = 0;
        while (index < records.length) {
          const record = records[index]!;
          if (record.status === 'cleanup_pending' && isDue(record, now())) {
            if (!(await cleanRecord(scope, records, index))) index += 1;
            continue;
          }
          if (connectivity !== 'online' || !isUploadDue(record, now())) {
            index += 1;
            continue;
          }

          records[index] = { ...record, nextRetryAt: null, status: 'uploading' };
          await save(scope, records);
          const controller = new AbortController();
          activeUpload = { controller, ...scope };
          try {
            const uploaded = await uploadCapture(toUploadInput(record, scope, controller.signal));
            if (!isOwnedRemoteUpload(uploaded, scope, record.idempotencyKey))
              throw new Error('Upload key is outside capture scope');
            records[index] = {
              ...record,
              nextRetryAt: null,
              remoteBucket: uploaded.bucket,
              remoteKey: uploaded.key,
              status: 'uploaded_pending_analysis',
            };
            await save(scope, records);
            index += 1;
          } catch {
            const attempts = record.attempts + 1;
            records[index] =
              attempts >= MAX_AUTO_ATTEMPTS
                ? { ...record, attempts, nextRetryAt: null, status: 'failed' }
                : {
                    ...record,
                    attempts,
                    nextRetryAt: now() + retryDelay(attempts),
                    status: 'retry_wait',
                  };
            await save(scope, records);
            index += 1;
          } finally {
            if (activeUpload?.controller === controller) activeUpload = undefined;
          }
        }
      });
    },

    retry(scope: MobileProductQueryScope, id: string) {
      return serialize(async () => {
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        if (index < 0) return false;
        const record = records[index]!;
        if (!['pending', 'retry_wait', 'failed'].includes(record.status)) return false;
        records[index] = { ...record, nextRetryAt: now(), status: 'pending' };
        await save(scope, records);
        notify(scope);
        return true;
      });
    },

    discard(scope: MobileProductQueryScope, id: string) {
      return serialize(async () => {
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        if (index < 0) return false;
        return finishRecord(scope, records, index);
      });
    },

    /** Persist the exact human confirmation before sending its count write. */
    confirmCount(scope: MobileProductQueryScope, id: string, input: ConfirmedCaptureCount) {
      return serialize(async () => {
        const intent = confirmedCountSchema.parse(input);
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        const record = records[index];
        if (
          !record ||
          record.status !== 'uploaded_pending_analysis' ||
          intent.roomId !== record.context.roomId ||
          intent.requestId !== `${record.idempotencyKey}:commit`
        ) {
          throw new Error('The capture is no longer available in this room.');
        }
        if (
          new Set(intent.items.map((item) => item.inventoryItemId)).size !== intent.items.length
        ) {
          throw new Error('Two readings name the same item.');
        }
        if (record.confirmedCount) {
          if (JSON.stringify(record.confirmedCount) !== JSON.stringify(intent)) {
            throw new Error(
              'This capture already has confirmed counts. Reopen it to retry the saved counts.',
            );
          }
          return record;
        }
        const confirmed = { ...record, confirmedCount: intent };
        records[index] = confirmed;
        await save(scope, records);
        return confirmed;
      });
    },

    completeAnalysis(scope: MobileProductQueryScope, id: string) {
      return serialize(async () => {
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        if (index < 0 || records[index]!.status !== 'uploaded_pending_analysis') return false;
        return finishRecord(scope, records, index);
      });
    },

    purgeScope(scope: MobileProductQueryScope) {
      assertCaptureScope(scope);
      if (
        activeUpload?.userId === scope.userId &&
        activeUpload.organizationId === scope.organizationId
      ) {
        activeUpload.controller.abort();
      }
      return serialize(async () => {
        const records = await load(scope);
        for (const record of records) {
          try {
            await files.remove(record.privateFilePath, scope);
          } catch {
            // Recursive exact-scope purge below is the final local owner.
          }
        }
        await files.purgeScope(scope);
        await save(scope, []);
      });
    },

    nextRetryAt(scope: MobileProductQueryScope, connectivity: Connectivity['status'] = 'online') {
      return serialize(async () => {
        const records = await load(scope);
        const retryTimes = records.flatMap((record) =>
          record.nextRetryAt !== null &&
          (record.status === 'cleanup_pending' ||
            (connectivity === 'online' && ['pending', 'retry_wait'].includes(record.status)))
            ? [record.nextRetryAt]
            : [],
        );
        return retryTimes.length === 0 ? null : Math.min(...retryTimes);
      });
    },
  };
  return queue;
}

export type CaptureQueue = ReturnType<typeof createCaptureQueue>;

type QueueConnectivity = Pick<Connectivity, 'status'>;

export async function startCaptureQueueOrchestrator({
  clearTimer = clearTimeout,
  getConnectivity,
  now = Date.now,
  observeConnectivity,
  queue,
  signal,
  scope,
  setTimer = setTimeout,
}: Readonly<{
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  getConnectivity: () => Promise<QueueConnectivity>;
  now?: () => number;
  observeConnectivity: (
    listener: (connectivity: QueueConnectivity) => void,
  ) => Readonly<{ remove(): void }>;
  queue: CaptureQueue;
  signal?: AbortSignal;
  scope: MobileProductQueryScope;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
}>) {
  assertCaptureScope(scope);
  let connected = false;
  let disposed = false;
  let failures = 0;
  let initialized = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tail: Promise<void> = Promise.resolve();
  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const scheduleAt = (timestamp: number) => {
    cancelTimer();
    if (!disposed) timer = setTimer(requestDrain, Math.max(1, timestamp - now()));
  };
  const scheduleFromQueue = async () => {
    const next = await queue.nextRetryAt(scope, connected ? 'online' : 'offline');
    if (next !== null) scheduleAt(next);
    else cancelTimer();
  };
  const drain = async () => {
    if (disposed) return;
    try {
      await queue.processDue(scope, connected ? 'online' : 'offline');
      failures = 0;
      await scheduleFromQueue();
    } catch {
      failures += 1;
      scheduleAt(now() + retryDelay(failures));
    }
  };
  function requestDrain() {
    tail = tail.then(drain, drain);
  }

  const subscription = observeConnectivity((connectivity) => {
    if (disposed) return;
    connected = connectivity.status === 'online';
    if (!connected) cancelTimer();
    if (initialized) requestDrain();
  });
  const unsubscribeQueue = queue.subscribe(scope, () => {
    if (initialized && !disposed) requestDrain();
  });
  let subscriptionRemoved = false;
  const dispose = () => {
    if (disposed && subscriptionRemoved) return;
    disposed = true;
    connected = false;
    cancelTimer();
    if (!subscriptionRemoved) {
      subscriptionRemoved = true;
      subscription.remove();
      unsubscribeQueue();
    }
    signal?.removeEventListener('abort', dispose);
  };
  const throwIfCancelled = () => {
    if (disposed || signal?.aborted === true) throw new CaptureQueueStartupCancelledError();
  };
  signal?.addEventListener('abort', dispose, { once: true });
  try {
    throwIfCancelled();
    await queue.recover(scope);
    throwIfCancelled();
    const connectivity = await getConnectivity();
    throwIfCancelled();
    connected = connectivity.status === 'online';
    initialized = true;
    requestDrain();
    await tail;
    throwIfCancelled();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    remove: dispose,
    whenIdle: () => tail,
  };
}

export class CaptureQueueStartupCancelledError extends Error {
  constructor() {
    super('Capture queue startup was cancelled');
    this.name = 'CaptureQueueStartupCancelledError';
  }
}

function normalizeRecord(
  record: CaptureQueueRecord,
  scope: MobileProductQueryScope,
  files: CaptureFileStore,
  currentTime: number,
): CaptureQueueRecord | null {
  try {
    assertCaptureScope(scope);
    assertCaptureId(record.id);
    if (
      (record.confirmedCount !== undefined &&
        (record.confirmedCount.roomId !== record.context.roomId ||
          record.confirmedCount.requestId !== `${record.idempotencyKey}:commit` ||
          !['uploaded_pending_analysis', 'cleanup_pending'].includes(record.status))) ||
      record.userId !== scope.userId ||
      record.organizationId !== scope.organizationId ||
      !files.isManaged(record.privateFilePath, scope) ||
      parseMobileShelfUploadReplayId(record.idempotencyKey)?.byteSize !== record.byteSize
    ) {
      return null;
    }
  } catch {
    return null;
  }

  const base = { ...record, remoteBucket: null, remoteKey: null };
  if (record.status === 'uploading') {
    return { ...base, nextRetryAt: currentTime, status: 'pending' };
  }
  if (record.status === 'pending') {
    return { ...base, nextRetryAt: record.nextRetryAt ?? currentTime };
  }
  if (record.status === 'retry_wait') {
    return {
      ...base,
      nextRetryAt: record.nextRetryAt ?? currentTime + retryDelay(Math.max(1, record.attempts)),
    };
  }
  if (record.status === 'failed') return { ...base, nextRetryAt: null };
  if (record.status === 'cleanup_pending') {
    return { ...record, nextRetryAt: record.nextRetryAt ?? currentTime };
  }
  if (
    !isOwnedRemoteUpload(
      { bucket: record.remoteBucket, key: record.remoteKey },
      scope,
      record.idempotencyKey,
    )
  )
    return null;
  if (record.status === 'uploaded_cleanup_pending') {
    // Older versions deleted photos immediately after upload. Preserve any
    // remaining file and the unread capture when upgrading, without reuploading.
    return {
      ...record,
      nextRetryAt: null,
      status: 'uploaded_pending_analysis',
    };
  }
  return { ...record, nextRetryAt: null };
}

function toUploadInput(
  record: CaptureQueueRecord,
  scope: MobileProductQueryScope,
  signal: AbortSignal,
): CaptureUploadInput {
  return {
    byteSize: record.byteSize,
    fileName: record.fileName,
    idempotencyKey: record.idempotencyKey,
    mime: record.mime,
    privateFilePath: record.privateFilePath,
    scope,
    signal,
  };
}

function isUploadDue(record: CaptureQueueRecord, currentTime: number): boolean {
  return (
    (record.status === 'pending' || record.status === 'retry_wait') &&
    record.nextRetryAt !== null &&
    record.nextRetryAt <= currentTime
  );
}

function isDue(record: CaptureQueueRecord, currentTime: number): boolean {
  return record.nextRetryAt !== null && record.nextRetryAt <= currentTime;
}

function retryDelay(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (Math.min(MAX_AUTO_ATTEMPTS, attempts) - 1));
}

function storageKey(scope: MobileProductQueryScope): string {
  assertCaptureScope(scope);
  return `${STORAGE_PREFIX}:${scope.userId}:${scope.organizationId}`;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function managedBytes(records: readonly CaptureQueueRecord[]): number {
  return records.reduce((total, record) => total + record.byteSize, 0);
}

function isOwnedRemoteUpload(
  upload: Readonly<{ bucket: string | null; key: string | null }>,
  scope: MobileProductQueryScope,
  replayId: string,
): boolean {
  if (upload.bucket !== 'org-uploads' || upload.key === null) return false;
  const parts = upload.key.split('/');
  try {
    return (
      parts.length === 4 &&
      parts[0] === scope.organizationId &&
      parts[1] === scope.userId &&
      parts[2] === 'scans' &&
      parts[3] === buildMobileShelfUploadObjectName(replayId)
    );
  } catch {
    return false;
  }
}
