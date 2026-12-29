import { ids } from '../../../test/tracking-fixtures';
import { toLandedNativePath } from '../native-intent';
import {
  createPendingNativeIntentStore,
  PENDING_NATIVE_INTENT_KEY,
  PENDING_NATIVE_INTENT_TTL_MS,
  type PendingNativeIntentStorage,
} from '../pending-native-intent';

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../../auth/client', () => ({
  authClient: { auth: { exchangeCodeForSession: jest.fn() } },
}));

const now = 1_900_000_000_000;
const first = `procuremate://inventory/item/${ids.item}`;
const latest = `procuremate://inventory/room/${ids.room}`;

describe('PendingNativeIntentStore', () => {
  it('persists only the latest approved intent and atomically consumes it across remounts', async () => {
    const storage = createMemoryStorage();
    const store = createStore(storage);

    await expect(store.stage(first)).resolves.toBe(true);
    await expect(store.stage(latest)).resolves.toBe(true);
    await expect(store.peek()).resolves.toEqual({
      path: latest,
      target: `/track/room/${ids.room}`,
    });

    const remounted = createStore(storage);
    await expect(remounted.take()).resolves.toEqual({
      path: latest,
      target: `/track/room/${ids.room}`,
    });
    await expect(remounted.take()).resolves.toBeNull();
  });

  it('serializes concurrent stages so the most recently completed call wins', async () => {
    const storage = createMemoryStorage();
    const store = createStore(storage);

    await Promise.all([store.stage(first), store.stage(latest)]);

    await expect(store.peek()).resolves.toEqual({
      path: latest,
      target: `/track/room/${ids.room}`,
    });
  });

  it('keeps the older durable link when a newer stage write rejects', async () => {
    const memory = createMemoryStorage();
    let setFailures = 0;
    const storage: PendingNativeIntentStorage = {
      ...memory,
      setItem: async (key, value) => {
        if (setFailures > 0) {
          setFailures -= 1;
          throw new Error('set unavailable');
        }
        await memory.setItem(key, value);
      },
    };
    const store = createStore(storage);
    await store.stage(first);
    const oldDelivery = await store.beginDelivery();
    setFailures = 1;

    await expect(store.stage(latest)).rejects.toThrow('set unavailable');
    expect(oldDelivery?.markNavigated()).toBe(false);
    const recovered = await store.beginDelivery();
    expect(recovered?.intent).toEqual({ path: first, target: `/track/item/${ids.item}` });
    expect(recovered?.markNavigated()).toBe(true);
    await expect(recovered?.settle()).resolves.toBeUndefined();
    await expect(store.peek()).resolves.toBeNull();
  });

  it.each([
    ['corrupt JSON', '{corrupt'],
    [
      'unknown envelope fields',
      JSON.stringify({ version: 1, path: first, createdAt: now, extra: true }),
    ],
    ['future version', JSON.stringify({ version: 2, path: first, createdAt: now })],
    ['future timestamp', JSON.stringify({ version: 1, path: first, createdAt: now + 1 })],
    [
      'expired timestamp',
      JSON.stringify({
        version: 1,
        path: first,
        createdAt: now - PENDING_NATIVE_INTENT_TTL_MS - 1,
      }),
    ],
    [
      'feature no longer approved',
      JSON.stringify({
        version: 1,
        path: 'procuremate://buy',
        createdAt: now,
      }),
    ],
  ])('deletes %s on every read', async (_label, raw) => {
    const storage = createMemoryStorage();
    const store = createStore(storage);
    await storage.setItem(PENDING_NATIVE_INTENT_KEY, raw);

    await expect(store.peek()).resolves.toBeNull();
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBeNull();
  });

  it('does not persist unapproved paths', async () => {
    const storage = createMemoryStorage();
    const store = createStore(storage);

    await expect(store.stage('procuremate://scan')).resolves.toBe(false);
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBeNull();
  });

  it.each([
    ['procuremate://timeline', '/timeline'],
    ['procuremate://reports', '/reports'],
    ['procuremate://reports/usage', '/reports/usage'],
  ])(
    'revalidates a durable landed reporting link %s across a real-store remount',
    async (path, target) => {
      const storage = createMemoryStorage();
      const store = createStore(storage);

      await expect(store.stage(path)).resolves.toBe(true);
      const remounted = createStore(storage);

      await expect(remounted.peek()).resolves.toEqual({ path, target });
    },
  );

  it('keeps a delivery durable through navigation and preserves its original expiry', async () => {
    let currentTime = now;
    const storage = createMemoryStorage();
    const store = createPendingNativeIntentStore({
      now: () => currentTime,
      resolvePath: toLandedNativePath,
      storage,
    });
    await store.stage(first);
    const delivery = await store.beginDelivery();
    expect(delivery).not.toBeNull();
    currentTime += 60_000;

    expect(delivery?.markNavigated()).toBe(true);
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBe(
      JSON.stringify({ version: 1, path: first, createdAt: now }),
    );

    await expect(delivery?.settle()).resolves.toBeUndefined();
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBeNull();
  });

  it('supersedes an older delivery claim when a newer stage is requested', async () => {
    const storage = createMemoryStorage();
    const store = createStore(storage);
    await store.stage(first);
    const oldDelivery = await store.beginDelivery();
    expect(oldDelivery).not.toBeNull();
    await store.stage(latest);

    expect(oldDelivery?.markNavigated()).toBe(false);
    const newestDelivery = await store.beginDelivery();
    expect(newestDelivery?.intent).toEqual({
      path: latest,
      target: `/track/room/${ids.room}`,
    });
    expect(newestDelivery?.markNavigated()).toBe(true);
    await expect(newestDelivery?.settle()).resolves.toBeUndefined();
    await expect(store.peek()).resolves.toBeNull();
  });

  it('retries delivered-record cleanup without refreshing TTL or navigating again', async () => {
    const memory = createMemoryStorage();
    let removeFailures = 1;
    const storage: PendingNativeIntentStorage = {
      ...memory,
      removeItem: async (key) => {
        if (removeFailures > 0) {
          removeFailures -= 1;
          throw new Error('remove unavailable');
        }
        await memory.removeItem(key);
      },
    };
    const store = createStore(storage);
    await store.stage(first);
    const delivery = await store.beginDelivery();
    expect(delivery?.markNavigated()).toBe(true);

    await expect(delivery?.settle()).rejects.toThrow('remove unavailable');
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBe(
      JSON.stringify({ version: 1, path: first, createdAt: now }),
    );

    await expect(store.beginDelivery()).resolves.toBeNull();
    await expect(storage.getItem(PENDING_NATIVE_INTENT_KEY)).resolves.toBeNull();
  });
});

function createStore(storage: PendingNativeIntentStorage) {
  return createPendingNativeIntentStore({
    now: () => now,
    resolvePath: toLandedNativePath,
    storage,
  });
}

function createMemoryStorage(): PendingNativeIntentStorage {
  const values = new Map<string, string>();
  return {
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
