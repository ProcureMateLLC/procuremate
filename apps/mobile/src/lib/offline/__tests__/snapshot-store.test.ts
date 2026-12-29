import { z } from 'zod';

import type { MobileProductQueryScope } from '../../query/query-key';
import { createSnapshotStore, type SnapshotStorage } from '../snapshot-store';

const payloadSchema = z.object({ value: z.string() }).strict();
const firstScope = { userId: 'user-1', organizationId: 'org-1' } as const;
const secondUser = { userId: 'user-2', organizationId: 'org-1' } as const;
const secondOrganization = { userId: 'user-1', organizationId: 'org-2' } as const;

it('isolates data by user, organization, endpoint, and contract version', async () => {
  const storage = memoryStorage();
  const store = createSnapshotStore({ now: () => 2_000, storage });
  await store.save({
    contractVersion: 1,
    data: { value: 'first workspace' },
    endpoint: 'today',
    scope: firstScope,
  });

  await expect(read(store, firstScope, 'today', 1)).resolves.toMatchObject({
    data: { value: 'first workspace' },
  });
  await expect(read(store, secondUser, 'today', 1)).resolves.toBeNull();
  await expect(read(store, secondOrganization, 'today', 1)).resolves.toBeNull();
  await expect(read(store, firstScope, 'bootstrap', 1)).resolves.toBeNull();
  await expect(read(store, firstScope, 'today', 2)).resolves.toBeNull();
});

it('rejects and removes corrupt, wrong-storage-version, and wrong-payload snapshots', async () => {
  const storage = memoryStorage();
  const store = createSnapshotStore({ now: () => 2_000, storage });
  const saved = await store.save({
    contractVersion: 1,
    data: { value: 'valid' },
    endpoint: 'today',
    scope: firstScope,
  });

  await storage.setItem(saved.storageKey, '{not-json');
  await expect(read(store, firstScope, 'today', 1)).resolves.toBeNull();
  await expect(storage.getItem(saved.storageKey)).resolves.toBeNull();

  await storage.setItem(
    saved.storageKey,
    JSON.stringify({
      storageVersion: 2,
      contractVersion: 1,
      endpoint: 'today',
      userId: 'user-1',
      organizationId: 'org-1',
      savedAt: 1_000,
      data: { value: 'wrong version' },
    }),
  );
  await expect(read(store, firstScope, 'today', 1)).resolves.toBeNull();

  await store.save({
    contractVersion: 1,
    data: { value: 4 },
    endpoint: 'today',
    scope: firstScope,
  });
  await expect(read(store, firstScope, 'today', 1)).resolves.toBeNull();
});

it('returns saved time, age, and a truthful stale flag', async () => {
  let now = 1_000;
  const store = createSnapshotStore({ now: () => now, storage: memoryStorage() });
  await store.save({
    contractVersion: 1,
    data: { value: 'verified' },
    endpoint: 'today',
    scope: firstScope,
  });
  now = 6_001;

  await expect(
    store.read({
      contractVersion: 1,
      endpoint: 'today',
      schema: payloadSchema,
      scope: firstScope,
      staleAfterMs: 5_000,
    }),
  ).resolves.toEqual({
    ageMs: 5_001,
    data: { value: 'verified' },
    savedAt: 1_000,
    stale: true,
  });
});

it('loads bootstrap only through the matching user-scoped latest-scope pointer', async () => {
  const store = createSnapshotStore({ now: () => 2_000, storage: memoryStorage() });
  await store.save({
    contractVersion: 1,
    data: { value: 'workspace bootstrap' },
    endpoint: 'bootstrap',
    scope: firstScope,
  });

  await expect(
    store.readLatestBootstrap({
      contractVersion: 1,
      schema: payloadSchema,
      staleAfterMs: 1_000,
      userId: 'user-1',
    }),
  ).resolves.toMatchObject({
    scope: firstScope,
    snapshot: { data: { value: 'workspace bootstrap' }, savedAt: 2_000 },
  });
  await expect(
    store.readLatestBootstrap({
      contractVersion: 1,
      schema: payloadSchema,
      staleAfterMs: 1_000,
      userId: 'user-2',
    }),
  ).resolves.toBeNull();
});

it('purges only the requested scope across contract versions and clears its latest pointer', async () => {
  const store = createSnapshotStore({ now: () => 2_000, storage: memoryStorage() });
  for (const contractVersion of [1, 2]) {
    await store.save({
      contractVersion,
      data: { value: `prior-${contractVersion}` },
      endpoint: 'bootstrap',
      scope: firstScope,
    });
  }
  await store.save({
    contractVersion: 1,
    data: { value: 'other workspace' },
    endpoint: 'today',
    scope: secondOrganization,
  });

  await store.clearScope(firstScope);

  await expect(read(store, firstScope, 'bootstrap', 1)).resolves.toBeNull();
  await expect(read(store, firstScope, 'bootstrap', 2)).resolves.toBeNull();
  await expect(read(store, secondOrganization, 'today', 1)).resolves.toMatchObject({
    data: { value: 'other workspace' },
  });
  await expect(
    store.readLatestBootstrap({
      contractVersion: 2,
      schema: payloadSchema,
      staleAfterMs: 1_000,
      userId: 'user-1',
    }),
  ).resolves.toBeNull();
});

it('orders a scope purge after an already-started deferred save', async () => {
  const storage = memoryStorage();
  const originalSet = storage.setItem;
  let releaseWrite: (() => void) | undefined;
  storage.setItem = async (key, value) => {
    await new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    await originalSet(key, value);
  };
  const store = createSnapshotStore({ now: () => 2_000, storage });
  const save = store.save({
    contractVersion: 1,
    data: { value: 'prior workspace' },
    endpoint: 'today',
    scope: firstScope,
  });
  const clear = store.clearScope(firstScope);

  await Promise.resolve();
  releaseWrite?.();
  await save;
  await clear;

  await expect(read(store, firstScope, 'today', 1)).resolves.toBeNull();
});

it('does not let a corrupt read remove a valid save queued behind it', async () => {
  const storage = memoryStorage();
  const store = createSnapshotStore({ now: () => 2_000, storage });
  const saved = await store.save({
    contractVersion: 1,
    data: { value: 'old' },
    endpoint: 'today',
    scope: firstScope,
  });
  await storage.setItem(saved.storageKey, '{corrupt');
  const originalGet = storage.getItem;
  const readStarted = deferred<void>();
  const releaseRead = deferred<void>();
  storage.getItem = async (key) => {
    const captured = await originalGet(key);
    if (key === saved.storageKey) {
      readStarted.resolve();
      await releaseRead.promise;
    }
    return captured;
  };

  const corruptRead = read(store, firstScope, 'today', 1);
  await readStarted.promise;
  const validSave = store.save({
    contractVersion: 1,
    data: { value: 'new valid value' },
    endpoint: 'today',
    scope: firstScope,
  });
  releaseRead.resolve();

  await expect(corruptRead).resolves.toBeNull();
  await validSave;
  await expect(read(store, firstScope, 'today', 1)).resolves.toMatchObject({
    data: { value: 'new valid value' },
  });
});

it('does not return a snapshot while an earlier scope clear is still in flight', async () => {
  const storage = memoryStorage();
  const store = createSnapshotStore({ now: () => 2_000, storage });
  await store.save({
    contractVersion: 1,
    data: { value: 'must be cleared' },
    endpoint: 'today',
    scope: firstScope,
  });
  const clearStarted = deferred<void>();
  const releaseClear = deferred<void>();
  const originalKeys = storage.getAllKeys;
  storage.getAllKeys = async () => {
    clearStarted.resolve();
    await releaseClear.promise;
    return originalKeys();
  };

  const clear = store.clearScope(firstScope);
  await clearStarted.promise;
  let readSettled = false;
  const afterClear = read(store, firstScope, 'today', 1).finally(() => {
    readSettled = true;
  });
  await Promise.resolve();
  expect(readSettled).toBe(false);
  releaseClear.resolve();

  await clear;
  await expect(afterClear).resolves.toBeNull();
});

it.each(['capture', 'chat', 'invoice', '/api/mobile/anything'])(
  'rejects unsafe or arbitrary endpoint %s before persistence',
  async (endpoint) => {
    const storage = memoryStorage();
    const store = createSnapshotStore({ now: () => 2_000, storage });

    await expect(
      store.save({
        contractVersion: 1,
        data: { value: 'sensitive' },
        endpoint: endpoint as never,
        scope: firstScope,
      }),
    ).rejects.toThrow('Snapshot endpoint is not approved');
    expect(storage.values.size).toBe(0);
  },
);

function read(
  store: ReturnType<typeof createSnapshotStore>,
  scope: MobileProductQueryScope,
  endpoint: 'bootstrap' | 'today',
  contractVersion: number,
) {
  return store.read({
    contractVersion,
    endpoint,
    schema: payloadSchema,
    scope,
    staleAfterMs: 1_000,
  });
}

function memoryStorage(): SnapshotStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getAllKeys: () => Promise.resolve([...values.keys()]),
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    multiRemove: (keys) => {
      for (const key of keys) values.delete(key);
      return Promise.resolve();
    },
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}
