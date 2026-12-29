import { z } from 'zod';

export const PENDING_NATIVE_INTENT_KEY = 'procuremate.pending-native-intent';
export const PENDING_NATIVE_INTENT_TTL_MS = 24 * 60 * 60 * 1_000;

const pendingSchema = z
  .object({ version: z.literal(1), path: z.string().min(1), createdAt: z.number().int() })
  .strict();

export type PendingNativeIntentStorage = Readonly<{
  getItem: (key: string) => Promise<string | null>;
  removeItem: (key: string) => Promise<void>;
  setItem: (key: string, value: string) => Promise<void>;
}>;

type ResolvedPendingNativeIntent = Readonly<{ path: string; target: string }>;
type PendingNativeIntentDelivery = Readonly<{
  intent: ResolvedPendingNativeIntent;
  markNavigated: () => boolean;
  release: () => void;
  settle: () => Promise<void>;
}>;

export interface PendingNativeIntentStore {
  beginDelivery(): Promise<PendingNativeIntentDelivery | null>;
  peek(): Promise<ResolvedPendingNativeIntent | null>;
  stage(path: string): Promise<boolean>;
  subscribe(listener: () => void): () => void;
  take(): Promise<ResolvedPendingNativeIntent | null>;
}

export function createPendingNativeIntentStore({
  now,
  resolvePath,
  storage,
}: Readonly<{
  now: () => number;
  resolvePath: (path: string) => string | null;
  storage: PendingNativeIntentStorage;
}>): PendingNativeIntentStore {
  let tail: Promise<void> = Promise.resolve();
  let requestedRevision = 0;
  let deliveredRaw: string | null = null;
  const listeners = new Set<() => void>();
  const exclusive = <Result>(operation: () => Promise<Result>): Promise<Result> => {
    const result = tail.then(operation, operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  type ValidPending = Readonly<{
    intent: ResolvedPendingNativeIntent;
    raw: string;
  }>;
  const readValid = async (): Promise<ValidPending | null> => {
    const raw = await storage.getItem(PENDING_NATIVE_INTENT_KEY);
    if (raw === null) return null;

    const parsed = pendingSchema.safeParse(safeJson(raw));
    const currentTime = now();
    const target = parsed.success ? resolvePath(parsed.data.path) : null;
    if (
      !parsed.success ||
      parsed.data.createdAt > currentTime ||
      currentTime - parsed.data.createdAt > PENDING_NATIVE_INTENT_TTL_MS ||
      target === null
    ) {
      await storage.removeItem(PENDING_NATIVE_INTENT_KEY);
      return null;
    }
    return { intent: { path: parsed.data.path, target }, raw };
  };

  return {
    beginDelivery: () =>
      exclusive(async () => {
        const revision = requestedRevision;
        const pending = await readValid();
        if (pending === null) {
          deliveredRaw = null;
          return null;
        }
        if (deliveredRaw === pending.raw) {
          await storage.removeItem(PENDING_NATIVE_INTENT_KEY);
          if (deliveredRaw === pending.raw) deliveredRaw = null;
          return null;
        }

        let marked = false;
        return {
          intent: pending.intent,
          markNavigated: () => {
            if (marked) return true;
            if (revision !== requestedRevision) return false;
            marked = true;
            deliveredRaw = pending.raw;
            return true;
          },
          release: () => {
            if (!marked) return;
            marked = false;
            if (deliveredRaw === pending.raw) deliveredRaw = null;
          },
          settle: () =>
            exclusive(async () => {
              if (!marked) return;
              const current = await readValid();
              if (current?.raw === pending.raw) {
                await storage.removeItem(PENDING_NATIVE_INTENT_KEY);
              }
              if (deliveredRaw === pending.raw) deliveredRaw = null;
            }),
        };
      }),
    peek: () => exclusive(async () => (await readValid())?.intent ?? null),
    stage: (path) => {
      if (resolvePath(path) === null) return Promise.resolve(false);
      requestedRevision += 1;
      for (const listener of listeners) listener();
      return exclusive(async () => {
        await storage.setItem(
          PENDING_NATIVE_INTENT_KEY,
          JSON.stringify({ version: 1, path, createdAt: now() }),
        );
        return true;
      });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    take: () =>
      exclusive(async () => {
        const pending = await readValid();
        if (pending !== null) {
          await storage.removeItem(PENDING_NATIVE_INTENT_KEY);
          if (deliveredRaw === pending.raw) deliveredRaw = null;
        }
        return pending?.intent ?? null;
      }),
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
