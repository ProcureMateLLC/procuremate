import { buildMobileShelfUploadObjectName } from '@procuremate/shared-types';

import type { MobileProductQueryScope } from '../../query/query-key';
import type { CaptureUploadInput } from '../../api/upload';
import {
  CAPTURE_QUEUE_MAX_MANAGED_BYTES,
  CAPTURE_QUEUE_MAX_RECORDS,
  CaptureQueueOverflowError,
  createCaptureQueue,
  startCaptureQueueOrchestrator,
  type CaptureFileStore,
  type CaptureQueueStorage,
} from '../capture-queue';

const firstScope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
} as const;
const secondScope = {
  organizationId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4442-8444-444444444444',
} as const;
const roomId = '55555555-5555-4555-8555-555555555555';

function remoteKey(scope: MobileProductQueryScope, replayId: string): string {
  return `${scope.organizationId}/${scope.userId}/scans/${buildMobileShelfUploadObjectName(replayId)}`;
}

function harness() {
  let now = 1_000;
  let nextId = 0;
  const storage = memoryStorage();
  const files = memoryFiles();
  const uploadCapture = jest.fn(async (input: CaptureUploadInput) => ({
    bucket: 'org-uploads',
    key: remoteKey(input.scope, input.idempotencyKey),
  }));
  const create = () =>
    createCaptureQueue({
      createId: () => `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
      files,
      now: () => now,
      storage,
      uploadCapture,
    });
  return {
    advanceTo: (value: number) => {
      now = value;
    },
    create,
    files,
    readNow: () => now,
    storage,
    uploadCapture,
  };
}

async function enqueue(
  queue: ReturnType<typeof createCaptureQueue>,
  scope: MobileProductQueryScope = firstScope,
) {
  return queue.enqueue({
    context: { kind: 'capture_analysis', roomId, source: 'camera' },
    mime: 'image/jpeg',
    scope,
    sourceFilePath: 'file:///camera-cache/raw-normalized.jpg',
  });
}

it('persists only scoped metadata plus an app-private file and recovers after remount', async () => {
  const { create, files, storage } = harness();
  const firstMount = create();
  const queued = await enqueue(firstMount);
  const secondMount = create();

  await expect(secondMount.inspect(firstScope)).resolves.toEqual([queued]);
  expect(queued.idempotencyKey).toBe(
    'pm-shelf-upload-v1.00000000-0000-4000-8000-000000000002.4096.jpeg',
  );
  expect(queued.privateFilePath).toBe(
    'file:///documents/capture-queue/00000000-0000-4000-8000-000000000001.jpg',
  );
  expect(files.persist).toHaveBeenCalledWith({
    id: '00000000-0000-4000-8000-000000000001',
    mime: 'image/jpeg',
    scope: firstScope,
    sourceFilePath: 'file:///camera-cache/raw-normalized.jpg',
  });
  const storedMetadata = [...storage.values.values()].join('');
  expect(storedMetadata).not.toContain('file:///camera-cache/raw-normalized.jpg');
  expect(storedMetadata).not.toContain('image_base64');
});

it('strictly isolates inspect, retry, process, and discard by user and organization', async () => {
  const { create, files, uploadCapture } = harness();
  const queue = create();
  const first = await enqueue(queue, firstScope);
  const second = await enqueue(queue, secondScope);

  await expect(queue.inspect(firstScope)).resolves.toEqual([first]);
  await expect(queue.inspect(secondScope)).resolves.toEqual([second]);
  await expect(queue.retry(secondScope, first.id)).resolves.toBe(false);
  await expect(queue.discard(secondScope, first.id)).resolves.toBe(false);

  await queue.processDue(secondScope, 'online');

  expect(uploadCapture).toHaveBeenCalledTimes(1);
  expect(uploadCapture).toHaveBeenCalledWith(
    expect.objectContaining({
      idempotencyKey: second.idempotencyKey,
      scope: secondScope,
    }),
  );
  expect(files.remove).not.toHaveBeenCalled();
  await queue.discard(secondScope, second.id);
  expect(files.remove).toHaveBeenCalledWith(second.privateFilePath, secondScope);
  await expect(queue.inspect(firstScope)).resolves.toEqual([first]);
});

it('uses bounded exponential retry, then waits for an explicit manual retry with the same key', async () => {
  const { advanceTo, create, uploadCapture } = harness();
  const queue = create();
  const original = await enqueue(queue);
  uploadCapture.mockRejectedValue(new Error('connection interrupted'));
  const expectedDelay = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000];
  let now = 1_000;

  for (const [index, delay] of expectedDelay.entries()) {
    advanceTo(now);
    await queue.processDue(firstScope, 'online');
    const [record] = await queue.inspect(firstScope);
    expect(record).toMatchObject({
      attempts: index + 1,
      idempotencyKey: original.idempotencyKey,
      nextRetryAt: now + delay,
      status: 'retry_wait',
    });
    now += delay;
  }

  advanceTo(now);
  await queue.processDue(firstScope, 'online');
  const [failed] = await queue.inspect(firstScope);
  expect(failed).toMatchObject({
    attempts: 8,
    idempotencyKey: original.idempotencyKey,
    nextRetryAt: null,
    status: 'failed',
  });

  uploadCapture.mockResolvedValueOnce({
    bucket: 'org-uploads',
    key: remoteKey(firstScope, original.idempotencyKey),
  });
  await expect(queue.retry(firstScope, original.id)).resolves.toBe(true);
  await queue.processDue(firstScope, 'online');
  expect(uploadCapture).toHaveBeenLastCalledWith(
    expect.objectContaining({ idempotencyKey: original.idempotencyKey }),
  );
  await expect(queue.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({ status: 'uploaded_pending_analysis' }),
  ]);
});

it('keeps an interrupted direct upload queued until its retry time', async () => {
  const { create, uploadCapture } = harness();
  const queue = create();
  const queued = await enqueue(queue);
  uploadCapture.mockRejectedValueOnce({ kind: 'upload_interrupted' });

  await queue.processDue(firstScope, 'online');

  await expect(queue.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({
      attempts: 1,
      id: queued.id,
      nextRetryAt: 6_000,
      status: 'retry_wait',
    }),
  ]);
});

it('recovers an uploading record after restart and replays its original idempotency key', async () => {
  const { create, storage, uploadCapture } = harness();
  const firstMount = create();
  const queued = await enqueue(firstMount);
  const [storageKey, raw] = [...storage.values.entries()][0]!;
  const envelope = JSON.parse(raw) as { records: Record<string, unknown>[] };
  envelope.records[0] = { ...envelope.records[0], status: 'uploading', nextRetryAt: null };
  storage.values.set(storageKey, JSON.stringify(envelope));

  const secondMount = create();
  await secondMount.recover(firstScope);
  await secondMount.processDue(firstScope, 'online');

  expect(uploadCapture).toHaveBeenCalledWith(
    expect.objectContaining({ idempotencyKey: queued.idempotencyKey }),
  );
  await expect(secondMount.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({ status: 'uploaded_pending_analysis' }),
  ]);
});

it('resumes terminal file cleanup after restart without uploading or reviewing again', async () => {
  const { advanceTo, create, files, uploadCapture } = harness();
  const firstMount = create();
  const queued = await enqueue(firstMount);
  await firstMount.processDue(firstScope, 'online');
  files.remove.mockRejectedValueOnce(new Error('file temporarily busy'));
  await firstMount.completeAnalysis(firstScope, queued.id);
  await expect(firstMount.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({ id: queued.id, status: 'cleanup_pending' }),
  ]);

  const secondMount = create();
  await secondMount.recover(firstScope);
  advanceTo(6_000);
  await secondMount.processDue(firstScope, 'online');

  expect(uploadCapture).toHaveBeenCalledTimes(1);
  expect(files.remove).toHaveBeenCalledTimes(2);
  await expect(secondMount.inspect(firstScope)).resolves.toEqual([]);
  expect(files.existing.has(queued.privateFilePath)).toBe(false);
});

it('lets a user inspect and discard a failed job, deleting its file and metadata', async () => {
  const { create, files } = harness();
  const queue = create();
  const queued = await enqueue(queue);

  await expect(queue.discard(firstScope, queued.id)).resolves.toBe(true);

  expect(files.remove).toHaveBeenCalledWith(queued.privateFilePath, firstScope);
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
});

it('purges every file and all metadata for only the signed-out scope', async () => {
  const { create, files } = harness();
  const queue = create();
  const first = await enqueue(queue, firstScope);
  const second = await enqueue(queue, secondScope);

  await queue.purgeScope(firstScope);

  expect(files.remove).toHaveBeenCalledWith(first.privateFilePath, firstScope);
  expect(files.remove).not.toHaveBeenCalledWith(second.privateFilePath, secondScope);
  expect(files.purgeScope).toHaveBeenCalledWith(firstScope);
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
  await expect(queue.inspect(secondScope)).resolves.toEqual([second]);
});

it('fails closed on corrupt or non-capture metadata without deleting an arbitrary path', async () => {
  const { create, files, storage } = harness();
  const queue = create();
  await enqueue(queue);
  const [storageKey, raw] = [...storage.values.entries()][0]!;
  const envelope = JSON.parse(raw) as { records: Record<string, unknown>[] };
  envelope.records[0] = {
    ...envelope.records[0],
    context: { kind: 'inventory_transfer', roomId, source: 'camera' },
    privateFilePath: 'file:///arbitrary/user-file.jpg',
  };
  storage.values.set(storageKey, JSON.stringify(envelope));

  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
  expect(files.remove).not.toHaveBeenCalled();
  expect(storage.values.has(storageKey)).toBe(false);

  await queue.purgeScope(firstScope);
  expect(files.purgeScope).toHaveBeenCalledWith(firstScope);
});

it('does nothing while offline and drains immediately on an offline-to-online transition', async () => {
  const { create, uploadCapture } = harness();
  const queue = create();
  await enqueue(queue);
  let listener: ((connectivity: { status: 'online' | 'offline' | 'unknown' }) => void) | undefined;
  const remove = jest.fn();
  const observeConnectivity = jest.fn((next) => {
    listener = next;
    return { remove };
  });

  const orchestrator = await startCaptureQueueOrchestrator({
    getConnectivity: () => Promise.resolve({ status: 'offline' as const }),
    observeConnectivity,
    queue,
    scope: firstScope,
  });
  expect(uploadCapture).not.toHaveBeenCalled();

  listener?.({ status: 'online' });
  await orchestrator.whenIdle();

  expect(uploadCapture).toHaveBeenCalledTimes(1);
  orchestrator.remove();
  expect(remove).toHaveBeenCalledTimes(1);
});

it('persists the exact uploaded key and capture context until analysis explicitly completes', async () => {
  const { create, files } = harness();
  const queue = create();
  const queued = await enqueue(queue);

  await queue.processDue(firstScope, 'online');
  expect(files.existing.has(queued.privateFilePath)).toBe(true);
  expect(files.remove).not.toHaveBeenCalled();
  await create().recover(firstScope);
  expect(files.existing.has(queued.privateFilePath)).toBe(true);

  await expect(queue.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({
      id: queued.id,
      status: 'uploaded_pending_analysis',
      remoteBucket: 'org-uploads',
      remoteKey: remoteKey(firstScope, queued.idempotencyKey),
      context: { kind: 'capture_analysis', roomId, source: 'camera' },
      idempotencyKey: queued.idempotencyKey,
    }),
  ]);
  await expect(queue.completeAnalysis(firstScope, queued.id)).resolves.toBe(true);
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
  expect(files.existing.has(queued.privateFilePath)).toBe(false);
});

it.each(['uploaded_cleanup_pending', 'uploaded_pending_analysis'])(
  'preserves legacy %s readings without reuploading or discarding them',
  async (status) => {
    const { create, files, storage, uploadCapture } = harness();
    const queue = create();
    const queued = await enqueue(queue);
    await queue.processDue(firstScope, 'online');
    const [key, raw] = [...storage.values.entries()][0]!;
    const envelope = JSON.parse(raw) as {
      storageVersion: number;
      records: Record<string, unknown>[];
    };
    envelope.storageVersion = 2;
    envelope.records[0] = { ...envelope.records[0], status };
    storage.values.set(key, JSON.stringify(envelope));
    if (status === 'uploaded_pending_analysis') files.existing.delete(queued.privateFilePath);

    const restarted = create();
    await restarted.processDue(firstScope, 'online');
    expect((await restarted.inspect(firstScope))[0]).toMatchObject({
      id: queued.id,
      status: 'uploaded_pending_analysis',
      remoteKey: remoteKey(firstScope, queued.idempotencyKey),
    });
    expect(uploadCapture).toHaveBeenCalledTimes(1);
    expect(files.remove).not.toHaveBeenCalled();
    await restarted.completeAnalysis(firstScope, queued.id);
    expect(files.existing.has(queued.privateFilePath)).toBe(false);
    expect(await restarted.inspect(firstScope)).toEqual([]);
  },
);

// A capture stuck after upload but before analysis has no path that re-runs
// the read, so it must at least be abandonable — before this it was a
// permanent 'Sent — reading' row whose Discard button silently no-oped.
it('lets a person discard a capture stuck awaiting analysis', async () => {
  const { create, files } = harness();
  const queue = create();
  const queued = await enqueue(queue);
  await queue.processDue(firstScope, 'online');
  await expect(queue.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({ id: queued.id, status: 'uploaded_pending_analysis' }),
  ]);

  await expect(queue.discard(firstScope, queued.id)).resolves.toBe(true);
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
  expect(files.existing.has(queued.privateFilePath)).toBe(false);
});

it('drops only one corrupt row while preserving valid siblings and cleaning only a provably managed file', async () => {
  const { create, files, storage } = harness();
  const queue = create();
  const first = await enqueue(queue);
  const second = await enqueue(queue);
  const [storageKey, raw] = [...storage.values.entries()][0]!;
  const envelope = JSON.parse(raw) as { records: Record<string, unknown>[] };
  envelope.records[0] = { ...envelope.records[0], context: { kind: 'transfer' } };
  storage.values.set(storageKey, JSON.stringify(envelope));

  await expect(queue.inspect(firstScope)).resolves.toEqual([second]);
  expect(files.remove).toHaveBeenCalledWith(first.privateFilePath, firstScope);
});

it('never deletes a valid sibling file referenced by a corrupt duplicate row', async () => {
  const { create, files, storage } = harness();
  const queue = create();
  const valid = await enqueue(queue);
  const [storageKey, raw] = [...storage.values.entries()][0]!;
  const envelope = JSON.parse(raw) as { records: Record<string, unknown>[] };
  envelope.records.unshift({ ...envelope.records[0], context: { kind: 'corrupt' } });
  storage.values.set(storageKey, JSON.stringify(envelope));

  await expect(queue.inspect(firstScope)).resolves.toEqual([valid]);
  expect(files.remove).not.toHaveBeenCalledWith(valid.privateFilePath, firstScope);
});

it.each([
  ['pending', null, 'pending'],
  ['retry_wait', null, 'retry_wait'],
  ['uploading', null, 'pending'],
  ['failed', 1_000, 'failed'],
])(
  'normalizes restored %s state without a zero-delay spin or permanent stall',
  async (status, nextRetryAt, expectedStatus) => {
    const { create, storage } = harness();
    const queue = create();
    await enqueue(queue);
    const [storageKey, raw] = [...storage.values.entries()][0]!;
    const envelope = JSON.parse(raw) as { records: Record<string, unknown>[] };
    envelope.records[0] = { ...envelope.records[0], status, nextRetryAt };
    storage.values.set(storageKey, JSON.stringify(envelope));

    await queue.recover(firstScope);
    const [record] = await queue.inspect(firstScope);
    expect(record?.status).toBe(expectedStatus);
    if (expectedStatus === 'pending' || expectedStatus === 'retry_wait') {
      expect(record?.nextRetryAt).toBeGreaterThanOrEqual(1_000);
    } else {
      expect(record?.nextRetryAt).toBeNull();
    }
  },
);

it('bounds both record count and aggregate managed bytes with a deterministic overflow error', async () => {
  const countHarness = harness();
  const countQueue = countHarness.create();
  for (let index = 0; index < CAPTURE_QUEUE_MAX_RECORDS; index += 1) await enqueue(countQueue);
  await expect(enqueue(countQueue)).rejects.toBeInstanceOf(CaptureQueueOverflowError);

  const bytesHarness = harness();
  const firstLargePath = 'file:///documents/capture-queue/00000000-0000-4000-8000-999999999999.jpg';
  bytesHarness.files.managed.add(firstLargePath);
  bytesHarness.files.persist.mockResolvedValue({
    byteSize: CAPTURE_QUEUE_MAX_MANAGED_BYTES,
    privateFilePath: firstLargePath,
  });
  const bytesQueue = bytesHarness.create();
  await enqueue(bytesQueue);
  await bytesQueue.processDue(firstScope, 'online');
  bytesHarness.files.persist.mockResolvedValueOnce({
    byteSize: 1,
    privateFilePath: 'file:///documents/capture-queue/00000000-0000-4000-8000-999999999998.jpg',
  });
  await expect(enqueue(bytesQueue)).rejects.toMatchObject({
    code: 'capture_queue_full',
    message: 'Capture queue is full. Retry or discard a waiting capture.',
  });
});

it('unsubscribes the connectivity listener when orchestrator startup fails', async () => {
  const { create } = harness();
  const queue = create();
  const remove = jest.fn();

  await expect(
    startCaptureQueueOrchestrator({
      getConnectivity: () => Promise.reject(new Error('network read failed')),
      observeConnectivity: () => ({ remove }),
      queue,
      scope: firstScope,
    }),
  ).rejects.toThrow('network read failed');
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each([
  { organizationId: '..', userId: firstScope.userId },
  { organizationId: firstScope.organizationId, userId: '%2e%2e' },
  { organizationId: 'org/slash', userId: firstScope.userId },
])(
  'rejects corrupted offline scope identifiers before storage or filesystem access',
  async (scope) => {
    const { create, files, storage } = harness();
    const queue = create();

    await expect(queue.inspect(scope)).rejects.toThrow('Capture scope is invalid');
    expect(storage.values.size).toBe(0);
    expect(files.purgeScope).not.toHaveBeenCalled();
  },
);

it('cancels and settles an in-flight authorized upload before exact-scope purge', async () => {
  const { create, uploadCapture } = harness();
  const queue = create();
  await enqueue(queue);
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  uploadCapture.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        markStarted?.();
        signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
  );

  const processing = queue.processDue(firstScope, 'online');
  await started;
  const purge = queue.purgeScope(firstScope);
  await expect(Promise.all([processing, purge])).resolves.toEqual([undefined, undefined]);
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
});

it.each([
  ['online', 'completeAnalysis'],
  ['offline', 'completeAnalysis'],
  ['online', 'discard'],
  ['offline', 'discard'],
] as const)('wakes an idle %s runner after %s cleanup fails', async (connectivity, finish) => {
  const { advanceTo, create, files, readNow } = harness();
  const queue = create();
  const record = await enqueue(queue);
  await queue.processDue(firstScope, 'online');
  let scheduled: (() => void) | undefined;
  let scheduledDelay = -1;
  const orchestrator = await startCaptureQueueOrchestrator({
    getConnectivity: () => Promise.resolve({ status: connectivity }),
    now: readNow,
    observeConnectivity: () => ({ remove: jest.fn() }),
    queue,
    scope: firstScope,
    setTimer: ((callback: () => void, delay: number) => {
      scheduled = callback;
      scheduledDelay = delay;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  expect(scheduled).toBeUndefined();
  files.remove.mockRejectedValueOnce(new Error('busy'));
  await queue[finish](firstScope, record.id);
  await orchestrator.whenIdle();

  expect(scheduledDelay).toBe(5_000);
  await expect(queue.inspect(firstScope)).resolves.toEqual([
    expect.objectContaining({ status: 'cleanup_pending', nextRetryAt: 6_000 }),
  ]);
  advanceTo(6_000);
  scheduled?.();
  await orchestrator.whenIdle();
  await expect(queue.inspect(firstScope)).resolves.toEqual([]);
  orchestrator.remove();
});

it('wakes only the subscribed scope for a new capture and stops after disposal', async () => {
  const { create, uploadCapture } = harness();
  const queue = create();
  const orchestrator = await startCaptureQueueOrchestrator({
    getConnectivity: async () => ({ status: 'online' }),
    observeConnectivity: () => ({ remove: jest.fn() }),
    queue,
    scope: firstScope,
  });
  await enqueue(queue, secondScope);
  await orchestrator.whenIdle();
  expect(uploadCapture).not.toHaveBeenCalled();
  await enqueue(queue, firstScope);
  await orchestrator.whenIdle();
  expect(uploadCapture).toHaveBeenCalledTimes(1);
  orchestrator.remove();
  await enqueue(queue, firstScope);
  await orchestrator.whenIdle();
  expect(uploadCapture).toHaveBeenCalledTimes(1);
});

it('does not schedule overdue uploads while offline', async () => {
  const { create, uploadCapture } = harness();
  const queue = create();
  await enqueue(queue);
  const setTimer = jest.fn();
  const orchestrator = await startCaptureQueueOrchestrator({
    getConnectivity: async () => ({ status: 'offline' }),
    observeConnectivity: () => ({ remove: jest.fn() }),
    queue,
    scope: firstScope,
    setTimer: setTimer as unknown as typeof setTimeout,
  });
  await enqueue(queue);
  await orchestrator.whenIdle();
  expect(setTimer).not.toHaveBeenCalled();
  expect(uploadCapture).not.toHaveBeenCalled();
  orchestrator.remove();
});

it('contains a transient storage read failure and schedules a bounded runtime retry', async () => {
  const base = memoryStorage();
  let reads = 0;
  const storage: CaptureQueueStorage = {
    ...base,
    getItem: (key) => {
      reads += 1;
      if (reads === 2) return Promise.reject(new Error('storage temporarily unavailable'));
      return base.getItem(key);
    },
  };
  const files = memoryFiles();
  const queue = createCaptureQueue({
    createId: () => '00000000-0000-4000-8000-000000000001',
    files,
    now: () => 1_000,
    storage,
    uploadCapture: jest.fn(),
  });
  let scheduledDelay = -1;
  const orchestrator = await startCaptureQueueOrchestrator({
    getConnectivity: () => Promise.resolve({ status: 'online' as const }),
    now: () => 1_000,
    observeConnectivity: () => ({ remove: jest.fn() }),
    queue,
    scope: firstScope,
    setTimer: ((_callback: () => void, delay: number) => {
      scheduledDelay = delay;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  expect(scheduledDelay).toBe(5_000);
  orchestrator.remove();
});

function memoryStorage(): CaptureQueueStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

function memoryFiles(): CaptureFileStore & {
  managed: Set<string>;
  existing: Set<string>;
  persist: jest.MockedFunction<CaptureFileStore['persist']>;
  purgeScope: jest.Mock<Promise<void>, [MobileProductQueryScope]>;
  remove: jest.MockedFunction<CaptureFileStore['remove']>;
} {
  const managed = new Set<string>();
  const existing = new Set<string>();
  const persist = jest.fn<
    ReturnType<CaptureFileStore['persist']>,
    Parameters<CaptureFileStore['persist']>
  >(async ({ id }) => {
    const privateFilePath = `file:///documents/capture-queue/${id}.jpg`;
    managed.add(privateFilePath);
    existing.add(privateFilePath);
    return { byteSize: 4096, privateFilePath };
  });
  const remove = jest.fn<
    ReturnType<CaptureFileStore['remove']>,
    Parameters<CaptureFileStore['remove']>
  >(async (privateFilePath) => {
    existing.delete(privateFilePath);
  });
  const purgeScope = jest.fn<Promise<void>, [MobileProductQueryScope]>(() => Promise.resolve());
  return {
    isManaged: (privateFilePath) => managed.has(privateFilePath),
    managed,
    existing,
    persist,
    purgeScope,
    remove,
  };
}

it.each(['claude', 'roboflow'] as const)(
  'preserves confirmed %s work through a fresh queue and refuses changed payloads',
  async (engine) => {
    const { create } = harness();
    const queue = create();
    const record = await enqueue(queue);
    await queue.processDue(firstScope, 'online');
    const intent = {
      roomId,
      requestId: `${record.idempotencyKey}:commit`,
      engine,
      items: [
        {
          key: 'original',
          name: 'Gloves',
          unit: 'box',
          quantity: 6,
          inventoryItemId: '99999999-9999-4999-8999-999999999999',
          codes: ['0123'],
          countConfidence: 'high' as const,
        },
      ],
    };
    await queue.confirmCount(firstScope, record.id, intent);
    const reopened = create();
    expect((await reopened.inspect(firstScope))[0]?.confirmedCount).toEqual(intent);
    await expect(reopened.confirmCount(firstScope, record.id, intent)).resolves.toMatchObject({
      confirmedCount: intent,
    });
    await expect(
      reopened.confirmCount(firstScope, record.id, {
        ...intent,
        items: [{ ...intent.items[0]!, quantity: 7 }],
      }),
    ).rejects.toThrow('already has confirmed counts');
    expect((await reopened.inspect(firstScope))[0]?.confirmedCount?.items[0]?.quantity).toBe(6);
  },
);

it('refuses confirmed counts from another tenant, room, or capture key', async () => {
  const { create } = harness();
  const queue = create();
  const record = await enqueue(queue);
  await queue.processDue(firstScope, 'online');
  const intent = {
    roomId,
    requestId: `${record.idempotencyKey}:commit`,
    engine: 'claude' as const,
    items: [
      {
        key: 'original',
        name: 'Gloves',
        unit: 'box',
        quantity: 6,
        inventoryItemId: '99999999-9999-4999-8999-999999999999',
        codes: [],
        countConfidence: 'high' as const,
      },
    ],
  };
  await expect(queue.confirmCount(secondScope, record.id, intent)).rejects.toThrow(
    'no longer available',
  );
  await expect(
    queue.confirmCount(firstScope, record.id, { ...intent, roomId: secondScope.organizationId }),
  ).rejects.toThrow('no longer available');
  await expect(
    queue.confirmCount(firstScope, record.id, { ...intent, requestId: 'other-capture:commit' }),
  ).rejects.toThrow('no longer available');
  expect((await queue.inspect(firstScope))[0]?.confirmedCount).toBeUndefined();
});
