import {
  buildMobileInvoiceUploadReplayId,
  parseMobileInvoiceUploadReplayId,
  type MobileInvoiceExtraction,
  type MobileInvoiceUploadExtension,
} from '@procuremate/shared-types';
import { z } from 'zod';

import type { SelectedDocument } from '../device/document';
import type { Connectivity } from '../device/network';
import type { MobileProductQueryScope } from '../query/query-key';
import { isInvoiceUploadMime, type InvoiceUploadMime } from '../api/invoice-intake';
import { assertCaptureId, assertCaptureScope } from './capture-validation';
import type { CaptureQueueStorage } from './capture-queue';

const STORAGE_VERSION = 1;
const STORAGE_PREFIX = '@procuremate/invoice-queue:v1';
const MAX_AUTO_ATTEMPTS = 8;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

const INVOICE_QUEUE_MAX_RECORDS = 20;
const INVOICE_QUEUE_MAX_MANAGED_BYTES = 64 * 1024 * 1024;

const invoiceLineSchema = z
  .object({
    amount: z.number().nullable(),
    description: z.string().min(1),
    quantity: z.number().finite(),
    unitPrice: z.number().nullable(),
  })
  .strict();
const extractionSchema: z.ZodType<MobileInvoiceExtraction> = z
  .object({
    confidence: z.number().finite(),
    filePath: z.string().min(1),
    invoiceDate: z.string().nullable(),
    lineCount: z.number().int().nonnegative(),
    lines: z.array(invoiceLineSchema),
    reconciled: z.boolean(),
    totalAmount: z.number().nullable(),
    vendorName: z.string().nullable(),
  })
  .strict();
const mimeSchema = z.enum([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
]);
const rawRecordSchema = z
  .object({
    attempts: z.number().int().nonnegative(),
    byteSize: z.number().int().positive(),
    cleanupAttempts: z.number().int().nonnegative().default(0),
    createdAt: z.number().int().nonnegative(),
    extraction: extractionSchema.nullable(),
    fileName: z.string().min(1).max(255),
    id: z.string(),
    mimeType: mimeSchema,
    nextRetryAt: z.number().int().nonnegative().nullable(),
    organizationId: z.string(),
    privateFilePath: z.string().min(1),
    replayId: z.string(),
    source: z.enum(['document', 'photo']),
    status: z.enum([
      'pending',
      'extracting',
      'retry_wait',
      'failed',
      'ready_cleanup_pending',
      'ready',
    ]),
    userId: z.string(),
  })
  .strict();

export type InvoiceQueueRecord = z.infer<typeof rawRecordSchema>;

export interface InvoiceFileStore {
  isManaged(privateFilePath: string, scope: MobileProductQueryScope): boolean;
  persist(
    input: Readonly<{
      id: string;
      mimeType: InvoiceUploadMime;
      scope: MobileProductQueryScope;
      sourceFilePath: string;
    }>,
  ): Promise<Readonly<{ byteSize: number; privateFilePath: string }>>;
  purgeScope(scope: MobileProductQueryScope): Promise<void>;
  remove(privateFilePath: string, scope: MobileProductQueryScope): Promise<void>;
}

type InvoiceQueueDependencies = Readonly<{
  createId: () => string;
  extractInvoice: (
    file: SelectedDocument,
    options: Readonly<{
      byteSize: number;
      replayId: string;
      scope: MobileProductQueryScope;
      signal: AbortSignal;
    }>,
  ) => Promise<MobileInvoiceExtraction>;
  files: InvoiceFileStore;
  now: () => number;
  storage: CaptureQueueStorage;
}>;

class InvoiceQueueOverflowError extends Error {
  readonly code = 'invoice_queue_full' as const;

  constructor() {
    super('Invoice queue is full. File or discard a waiting invoice.');
    this.name = 'InvoiceQueueOverflowError';
  }
}

export function createInvoiceQueue({
  createId,
  extractInvoice,
  files,
  now,
  storage,
}: InvoiceQueueDependencies) {
  let operationTail: Promise<void> = Promise.resolve();
  let activeExtraction:
    Readonly<{ controller: AbortController; organizationId: string; userId: string }> | undefined;
  const subscribers = new Map<string, Set<(records: readonly InvoiceQueueRecord[]) => void>>();
  const serialize = <Result>(operation: () => Promise<Result>) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const publish = (scope: MobileProductQueryScope, records: readonly InvoiceQueueRecord[]) => {
    for (const listener of subscribers.get(scopeKey(scope)) ?? []) listener(records);
  };
  const save = async (
    scope: MobileProductQueryScope,
    records: readonly InvoiceQueueRecord[],
  ): Promise<void> => {
    const key = storageKey(scope);
    if (records.length === 0) await storage.removeItem(key);
    else await storage.setItem(key, JSON.stringify({ storageVersion: STORAGE_VERSION, records }));
    publish(scope, records);
  };
  const dropCorruptFile = async (value: unknown, scope: MobileProductQueryScope) => {
    if (typeof value !== 'object' || value === null || !('privateFilePath' in value)) return;
    const candidate = value.privateFilePath;
    if (typeof candidate !== 'string' || !files.isManaged(candidate, scope)) return;
    try {
      await files.remove(candidate, scope);
    } catch {
      // Exact-scope purge owns an undeletable orphan at sign-out.
    }
  };
  const load = async (scope: MobileProductQueryScope): Promise<InvoiceQueueRecord[]> => {
    assertCaptureScope(scope);
    const raw = await storage.getItem(storageKey(scope));
    if (raw === null) return [];
    const decoded = parseJson(raw);
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      !('records' in decoded) ||
      !Array.isArray(decoded.records)
    ) {
      await storage.removeItem(storageKey(scope));
      publish(scope, []);
      return [];
    }

    const records: InvoiceQueueRecord[] = [];
    const corrupt: unknown[] = [];
    let changed = !('storageVersion' in decoded) || decoded.storageVersion !== STORAGE_VERSION;
    for (const value of decoded.records) {
      const parsed = rawRecordSchema.safeParse(value);
      const normalized = parsed.success ? normalizeRecord(parsed.data, scope, files, now()) : null;
      if (normalized === null) {
        changed = true;
        corrupt.push(value);
        continue;
      }
      if (JSON.stringify(normalized) !== JSON.stringify(value)) changed = true;
      records.push(normalized);
    }
    const validPaths = new Set(records.map((record) => record.privateFilePath));
    for (const value of corrupt) {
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

  const queue = {
    enqueue(
      input: Readonly<{
        file: SelectedDocument;
        scope: MobileProductQueryScope;
        source: 'document' | 'photo';
      }>,
    ) {
      return serialize(async () => {
        assertCaptureScope(input.scope);
        if (!isInvoiceUploadMime(input.file.mimeType) || input.file.uri.trim() === '') {
          throw new Error('That invoice file type is not supported');
        }
        const records = await load(input.scope);
        if (records.length >= INVOICE_QUEUE_MAX_RECORDS) throw new InvoiceQueueOverflowError();
        const id = createId();
        assertCaptureId(id);
        const persisted = await files.persist({
          id,
          mimeType: input.file.mimeType,
          scope: input.scope,
          sourceFilePath: input.file.uri,
        });
        if (managedBytes(records) + persisted.byteSize > INVOICE_QUEUE_MAX_MANAGED_BYTES) {
          await files.remove(persisted.privateFilePath, input.scope);
          throw new InvoiceQueueOverflowError();
        }
        const nonce = createId();
        assertCaptureId(nonce);
        const record: InvoiceQueueRecord = {
          attempts: 0,
          byteSize: persisted.byteSize,
          cleanupAttempts: 0,
          createdAt: now(),
          extraction: null,
          fileName: input.file.name,
          id,
          mimeType: input.file.mimeType,
          nextRetryAt: now(),
          organizationId: input.scope.organizationId,
          privateFilePath: persisted.privateFilePath,
          replayId: buildMobileInvoiceUploadReplayId(
            nonce,
            persisted.byteSize,
            extensionForMime(input.file.mimeType),
          ),
          source: input.source,
          status: 'pending',
          userId: input.scope.userId,
        };
        try {
          await save(input.scope, [...records, record]);
        } catch (error) {
          await files.remove(persisted.privateFilePath, input.scope);
          throw error;
        }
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
        if (connectivity !== 'online') return;
        const records = await load(scope);
        let index = 0;
        while (index < records.length) {
          const record = records[index]!;
          if (record.status === 'ready_cleanup_pending' && isDue(record, now())) {
            try {
              await files.remove(record.privateFilePath, scope);
              records[index] = { ...record, nextRetryAt: null, status: 'ready' };
            } catch {
              const cleanupAttempts = record.cleanupAttempts + 1;
              records[index] = {
                ...record,
                cleanupAttempts,
                nextRetryAt: now() + retryDelay(cleanupAttempts),
              };
            }
            await save(scope, records);
            index += 1;
            continue;
          }
          if (!isExtractionDue(record, now())) {
            index += 1;
            continue;
          }

          records[index] = { ...record, nextRetryAt: null, status: 'extracting' };
          await save(scope, records);
          const controller = new AbortController();
          activeExtraction = { controller, ...scope };
          try {
            const extraction = await extractInvoice(
              {
                mimeType: record.mimeType,
                name: record.fileName,
                size: record.byteSize,
                uri: record.privateFilePath,
              },
              {
                byteSize: record.byteSize,
                replayId: record.replayId,
                scope,
                signal: controller.signal,
              },
            );
            records[index] = {
              ...record,
              extraction,
              nextRetryAt: now(),
              status: 'ready_cleanup_pending',
            };
            await save(scope, records);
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
            if (activeExtraction?.controller === controller) activeExtraction = undefined;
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
        return true;
      });
    },

    discard(scope: MobileProductQueryScope, id: string) {
      return serialize(async () => {
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        if (index < 0) return false;
        const record = records[index]!;
        if (record.status !== 'ready') await files.remove(record.privateFilePath, scope);
        records.splice(index, 1);
        await save(scope, records);
        return true;
      });
    },

    complete(scope: MobileProductQueryScope, id: string) {
      return serialize(async () => {
        const records = await load(scope);
        const index = records.findIndex((record) => record.id === id);
        if (index < 0 || records[index]!.extraction === null) return false;
        const record = records[index]!;
        if (record.status !== 'ready') await files.remove(record.privateFilePath, scope);
        records.splice(index, 1);
        await save(scope, records);
        return true;
      });
    },

    purgeScope(scope: MobileProductQueryScope) {
      assertCaptureScope(scope);
      if (
        activeExtraction?.userId === scope.userId &&
        activeExtraction.organizationId === scope.organizationId
      ) {
        activeExtraction.controller.abort();
      }
      return serialize(async () => {
        const records = await load(scope);
        for (const record of records) {
          if (record.status === 'ready') continue;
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

    nextRetryAt(scope: MobileProductQueryScope) {
      return serialize(async () => {
        const records = await load(scope);
        const retryTimes = records.flatMap((record) =>
          record.nextRetryAt !== null &&
          ['pending', 'retry_wait', 'ready_cleanup_pending'].includes(record.status)
            ? [record.nextRetryAt]
            : [],
        );
        return retryTimes.length === 0 ? null : Math.min(...retryTimes);
      });
    },

    subscribe(
      scope: MobileProductQueryScope,
      listener: (records: readonly InvoiceQueueRecord[]) => void,
    ) {
      assertCaptureScope(scope);
      const key = scopeKey(scope);
      const active = subscribers.get(key) ?? new Set();
      active.add(listener);
      subscribers.set(key, active);
      return {
        remove: () => {
          active.delete(listener);
          if (active.size === 0) subscribers.delete(key);
        },
      };
    },
  };
  return queue;
}

export type InvoiceQueue = ReturnType<typeof createInvoiceQueue>;

export async function startInvoiceQueueOrchestrator({
  clearTimer = clearTimeout,
  getConnectivity,
  now = Date.now,
  observeConnectivity,
  queue,
  scope,
  setTimer = setTimeout,
  signal,
}: Readonly<{
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  getConnectivity: () => Promise<Pick<Connectivity, 'status'>>;
  now?: () => number;
  observeConnectivity: (
    listener: (connectivity: Pick<Connectivity, 'status'>) => void,
  ) => Readonly<{ remove(): void }>;
  queue: InvoiceQueue;
  scope: MobileProductQueryScope;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  /**
   * Cancels the awaited startup section — same contract as the capture
   * orchestrator's signal: a sign-out purging this scope must be able to stop
   * a startup already in flight, not just orchestrators that finished
   * starting.
   */
  signal?: AbortSignal;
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
    if (!disposed && connected) timer = setTimer(requestDrain, Math.max(1, timestamp - now()));
  };
  const scheduleFromQueue = async () => {
    const next = await queue.nextRetryAt(scope);
    if (next !== null) scheduleAt(next);
  };
  const drain = async () => {
    if (disposed || !connected) return;
    try {
      await queue.processDue(scope, 'online');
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

  const connectivity = observeConnectivity((next) => {
    if (disposed) return;
    connected = next.status === 'online';
    if (!connected) cancelTimer();
    else if (initialized) requestDrain();
  });
  const changes = queue.subscribe(scope, () => {
    if (initialized && connected) requestDrain();
  });
  const remove = () => {
    if (disposed) return;
    disposed = true;
    cancelTimer();
    connectivity.remove();
    changes.remove();
    signal?.removeEventListener('abort', remove);
  };
  const throwIfCancelled = () => {
    if (disposed || signal?.aborted === true) throw new InvoiceQueueStartupCancelledError();
  };
  signal?.addEventListener('abort', remove, { once: true });
  try {
    throwIfCancelled();
    await queue.recover(scope);
    throwIfCancelled();
    const current = await getConnectivity();
    throwIfCancelled();
    connected = current.status === 'online';
    initialized = true;
    if (connected) requestDrain();
    await tail;
    throwIfCancelled();
  } catch (error) {
    remove();
    throw error;
  }
  return { remove, whenIdle: () => tail };
}

export class InvoiceQueueStartupCancelledError extends Error {
  constructor() {
    super('Invoice queue startup was cancelled');
    this.name = 'InvoiceQueueStartupCancelledError';
  }
}

function normalizeRecord(
  record: InvoiceQueueRecord,
  scope: MobileProductQueryScope,
  files: InvoiceFileStore,
  currentTime: number,
): InvoiceQueueRecord | null {
  try {
    assertCaptureScope(scope);
    assertCaptureId(record.id);
    if (
      record.userId !== scope.userId ||
      record.organizationId !== scope.organizationId ||
      !files.isManaged(record.privateFilePath, scope) ||
      parseMobileInvoiceUploadReplayId(record.replayId)?.byteSize !== record.byteSize
    ) {
      return null;
    }
  } catch {
    return null;
  }
  if (record.status === 'extracting') {
    return { ...record, nextRetryAt: currentTime, status: 'pending' };
  }
  if (record.status === 'pending') {
    return { ...record, nextRetryAt: record.nextRetryAt ?? currentTime };
  }
  if (record.status === 'retry_wait') {
    return {
      ...record,
      nextRetryAt: record.nextRetryAt ?? currentTime + retryDelay(Math.max(1, record.attempts)),
    };
  }
  if (record.status === 'failed') return { ...record, nextRetryAt: null };
  if (record.extraction === null) return null;
  if (record.status === 'ready_cleanup_pending') {
    return {
      ...record,
      nextRetryAt:
        record.nextRetryAt ?? currentTime + retryDelay(Math.max(1, record.cleanupAttempts)),
    };
  }
  return { ...record, nextRetryAt: null };
}

function extensionForMime(mime: InvoiceUploadMime): MobileInvoiceUploadExtension {
  switch (mime) {
    case 'application/pdf':
      return 'pdf';
    case 'image/png':
      return 'png';
    case 'image/heic':
      return 'heic';
    case 'image/heif':
      return 'heif';
    case 'image/jpeg':
      return 'jpeg';
  }
}

function isExtractionDue(record: InvoiceQueueRecord, currentTime: number): boolean {
  return (
    (record.status === 'pending' || record.status === 'retry_wait') &&
    record.nextRetryAt !== null &&
    record.nextRetryAt <= currentTime
  );
}

function isDue(record: InvoiceQueueRecord, currentTime: number): boolean {
  return record.nextRetryAt !== null && record.nextRetryAt <= currentTime;
}

function retryDelay(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (Math.min(MAX_AUTO_ATTEMPTS, attempts) - 1));
}

function managedBytes(records: readonly InvoiceQueueRecord[]): number {
  return records.reduce(
    (total, record) => total + (record.status === 'ready' ? 0 : record.byteSize),
    0,
  );
}

function storageKey(scope: MobileProductQueryScope): string {
  return `${STORAGE_PREFIX}:${scope.userId}:${scope.organizationId}`;
}

function scopeKey(scope: MobileProductQueryScope): string {
  return `${scope.userId}:${scope.organizationId}`;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
