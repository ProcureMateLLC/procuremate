import type { SupportedStorage } from '@supabase/supabase-js';

import { authStorage } from './secure-store-adapter';

export type AuthCallbackDestination = 'reset_password' | 'onboarding' | 'home';
export type AuthRestartTarget = 'sign_in' | 'sign_up' | 'recovery';

export type AuthIntentRecord = Readonly<{
  destination: AuthCallbackDestination;
  flowId: string;
  restartTarget: AuthRestartTarget;
  storageId: string;
}>;

type PendingIntent = Readonly<{
  destination: AuthCallbackDestination;
  restartTarget: AuthRestartTarget;
}>;

type StoredIntent = Readonly<{
  destination: AuthCallbackDestination;
  flowId: string | null;
  restartTarget: AuthRestartTarget;
  version: 1;
}>;

type AuthIntentStoreOptions = Readonly<{
  getRandomValues?: (bytes: Uint8Array) => Uint8Array;
}>;

export type AuthIntentStore = ReturnType<typeof createAuthIntentStore>;

const indexKey = 'procuremate.auth-intents.v1.index';
const recordPrefix = 'procuremate.auth-intents.v1.';
const flowIdPattern = /^[a-zA-Z0-9_-]{8,64}$/;
const localIntentPattern = /^[a-f0-9]{32}$/;

export function createAuthIntentStore(
  storage: SupportedStorage,
  options: AuthIntentStoreOptions = {},
) {
  let mutationChain = Promise.resolve();

  const mutate = async <T>(operation: () => Promise<T>): Promise<T> => {
    const result = mutationChain.then(operation, operation);
    mutationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const write = async (storageId: string, intent: StoredIntent): Promise<void> => {
    await storage.setItem(recordKey(storageId), JSON.stringify(intent));
    const index = await readIndex(storage);
    if (!index.includes(storageId)) {
      await storage.setItem(indexKey, JSON.stringify([...index, storageId]));
    }
  };

  return {
    bindLocalIntent: (intentId: string, flowId: string): Promise<void> =>
      mutate(async () => {
        if (!localIntentPattern.test(intentId) || !flowIdPattern.test(flowId)) {
          throw new Error('Invalid authentication intent binding');
        }
        const storageId = `local.${intentId}`;
        const intent = await readIntent(storage, storageId);
        if (intent === null || intent.flowId !== null) {
          throw new Error('Authentication intent is no longer available');
        }
        await write(storageId, { ...intent, flowId });
      }),

    clearAll: (): Promise<void> =>
      mutate(async () => {
        const index = await readIndex(storage);
        for (const storageId of index) {
          await storage.removeItem(recordKey(storageId));
        }
        await storage.removeItem(indexKey);
      }),

    consume: (intent: AuthIntentRecord): Promise<void> =>
      mutate(async () => {
        const stored = await readIntent(storage, intent.storageId);
        if (
          stored === null ||
          stored.flowId !== intent.flowId ||
          stored.destination !== intent.destination ||
          stored.restartTarget !== intent.restartTarget
        ) {
          throw new Error('Authentication intent is no longer available');
        }
        await storage.removeItem(recordKey(intent.storageId));
        const index = await readIndex(storage);
        const remaining = index.filter((storageId) => storageId !== intent.storageId);
        if (remaining.length === 0) await storage.removeItem(indexKey);
        else await storage.setItem(indexKey, JSON.stringify(remaining));
      }),

    createLocalIntent: (intent: PendingIntent): Promise<string> =>
      mutate(async () => {
        const intentId = createCryptographicIntentId(options.getRandomValues);
        await write(`local.${intentId}`, { ...intent, flowId: null, version: 1 });
        return intentId;
      }),

    discardLocalIntent: (intentId: string): Promise<void> =>
      mutate(async () => {
        if (!localIntentPattern.test(intentId)) {
          throw new Error('Invalid authentication intent');
        }
        await removeRecord(storage, `local.${intentId}`);
      }),

    discardFlowIntent: (flowId: string): Promise<void> =>
      mutate(async () => {
        if (!flowIdPattern.test(flowId)) {
          throw new Error('Invalid authentication flow id');
        }
        await removeRecord(storage, `flow.${flowId}`);
      }),

    load: async ({
      flowId,
      localIntentId,
    }: Readonly<{ flowId: string; localIntentId?: string }>): Promise<AuthIntentRecord | null> => {
      if (!flowIdPattern.test(flowId)) return null;
      const storageId =
        localIntentId === undefined
          ? `flow.${flowId}`
          : localIntentPattern.test(localIntentId)
            ? `local.${localIntentId}`
            : null;
      if (storageId === null) return null;
      const intent = await readIntent(storage, storageId);
      if (intent === null || intent.flowId !== flowId) return null;
      return { ...intent, flowId, storageId };
    },

    saveFlowIntent: (flowId: string, intent: PendingIntent): Promise<void> =>
      mutate(async () => {
        if (!flowIdPattern.test(flowId)) throw new Error('Invalid authentication flow id');
        await write(`flow.${flowId}`, { ...intent, flowId, version: 1 });
      }),
  };
}

export const authIntentStore = createAuthIntentStore(authStorage);

function createCryptographicIntentId(
  suppliedGetRandomValues?: (bytes: Uint8Array) => Uint8Array,
): string {
  const getRandomValues =
    suppliedGetRandomValues ?? globalThis.crypto?.getRandomValues?.bind(globalThis.crypto);
  if (getRandomValues === undefined) {
    throw new Error('Secure random authentication intent generation is unavailable');
  }
  const bytes = getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readIndex(storage: SupportedStorage): Promise<string[]> {
  const raw = await storage.getItem(indexKey);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (value): value is string =>
            typeof value === 'string' &&
            (/^flow\.[a-zA-Z0-9_-]{8,64}$/.test(value) || /^local\.[a-f0-9]{32}$/.test(value)),
        )
      : [];
  } catch {
    return [];
  }
}

async function readIntent(
  storage: SupportedStorage,
  storageId: string,
): Promise<StoredIntent | null> {
  const raw = await storage.getItem(recordKey(storageId));
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStoredIntent(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isStoredIntent(value: unknown): value is StoredIntent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 4 &&
    record.version === 1 &&
    (record.flowId === null ||
      (typeof record.flowId === 'string' && flowIdPattern.test(record.flowId))) &&
    (record.destination === 'home' ||
      record.destination === 'onboarding' ||
      record.destination === 'reset_password') &&
    (record.restartTarget === 'sign_in' ||
      record.restartTarget === 'sign_up' ||
      record.restartTarget === 'recovery')
  );
}

function recordKey(storageId: string): string {
  return `${recordPrefix}${storageId}`;
}

async function removeRecord(storage: SupportedStorage, storageId: string): Promise<void> {
  await storage.removeItem(recordKey(storageId));
  const index = await readIndex(storage);
  const remaining = index.filter((indexedId) => indexedId !== storageId);
  if (remaining.length === 0) await storage.removeItem(indexKey);
  else await storage.setItem(indexKey, JSON.stringify(remaining));
}
