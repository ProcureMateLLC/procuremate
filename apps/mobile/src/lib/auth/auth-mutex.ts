export type AuthMutex = Readonly<{
  beginTeardown: () => AuthTeardownLease;
  captureStorageWrite: () => AuthStorageWriteGuard;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  runMutationExclusive: <T>(operation: (guard: AuthMutationGuard) => Promise<T>) => Promise<T>;
}>;

export type AuthMutationGuard = Readonly<{
  assertCurrent: () => void;
  isCurrent: () => boolean;
}>;

type AuthStorageWriteGuard = AuthMutationGuard &
  Readonly<{
    finish: () => void;
  }>;

type AuthTeardownLease = Readonly<{
  finish: () => Promise<void>;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
}>;

export class AuthSessionEndingError extends Error {
  constructor() {
    super('The authentication session is ending');
    this.name = 'AuthSessionEndingError';
  }
}

export function createAuthMutex(): AuthMutex {
  let tail = Promise.resolve();
  let generation = 0;
  let sessionEnding = false;
  let activeStorageWrites = 0;
  let resolveStorageWrites: (() => void) | null = null;
  let storageWritesSettled = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation, operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const guardFor = (capturedGeneration: number): AuthMutationGuard => {
    const isCurrent = () => !sessionEnding && capturedGeneration === generation;
    return {
      assertCurrent: () => {
        if (!isCurrent()) throw new AuthSessionEndingError();
      },
      isCurrent,
    };
  };

  return {
    beginTeardown: () => {
      if (sessionEnding) throw new AuthSessionEndingError();
      generation += 1;
      sessionEnding = true;
      const teardownGeneration = generation;
      let finishPromise: Promise<void> | null = null;
      return {
        finish: () => {
          if (finishPromise !== null) return finishPromise;
          finishPromise = enqueue(async () => {
            await storageWritesSettled;
            if (sessionEnding && generation === teardownGeneration) {
              sessionEnding = false;
              generation += 1;
            }
          });
          return finishPromise;
        },
        runExclusive: <T>(operation: () => Promise<T>): Promise<T> =>
          enqueue(async () => {
            if (!sessionEnding || generation !== teardownGeneration) {
              throw new AuthSessionEndingError();
            }
            await storageWritesSettled;
            if (!sessionEnding || generation !== teardownGeneration) {
              throw new AuthSessionEndingError();
            }
            return operation();
          }),
      };
    },
    captureStorageWrite: () => {
      const guard = guardFor(generation);
      guard.assertCurrent();
      if (activeStorageWrites === 0) {
        storageWritesSettled = new Promise<void>((resolve) => {
          resolveStorageWrites = resolve;
        });
      }
      activeStorageWrites += 1;
      let finished = false;
      return {
        ...guard,
        finish: () => {
          if (finished) return;
          finished = true;
          activeStorageWrites -= 1;
          if (activeStorageWrites === 0) {
            resolveStorageWrites?.();
            resolveStorageWrites = null;
          }
        },
      };
    },
    runExclusive: enqueue,
    runMutationExclusive: <T>(operation: (guard: AuthMutationGuard) => Promise<T>): Promise<T> => {
      const guard = guardFor(generation);
      try {
        guard.assertCurrent();
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueue(async () => {
        guard.assertCurrent();
        const result = await operation(guard);
        guard.assertCurrent();
        return result;
      });
    },
  };
}

export const authStorageMutationMutex = createAuthMutex();
