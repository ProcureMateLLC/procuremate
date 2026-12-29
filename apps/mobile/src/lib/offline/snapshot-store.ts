import { z } from 'zod';

import type { MobileProductQueryScope } from '../query/query-key';

const STORAGE_VERSION = 1;
const STORAGE_PREFIX = '@procuremate/snapshot:v1';
const POINTER_PREFIX = '@procuremate/snapshot-latest-bootstrap:v1';

const snapshotEndpointSchema = z.enum(['bootstrap', 'today']);
const storedSnapshotSchema = z
  .object({
    storageVersion: z.literal(STORAGE_VERSION),
    contractVersion: z.number().int().positive(),
    endpoint: snapshotEndpointSchema,
    userId: z.string().min(1),
    organizationId: z.string().min(1),
    savedAt: z.number().int().nonnegative(),
    data: z.unknown(),
  })
  .strict();
const latestPointerSchema = z
  .object({
    storageVersion: z.literal(STORAGE_VERSION),
    contractVersion: z.number().int().positive(),
    userId: z.string().min(1),
    organizationId: z.string().min(1),
  })
  .strict();

type SnapshotEndpoint = z.infer<typeof snapshotEndpointSchema>;

export interface SnapshotStorage {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  multiRemove(keys: readonly string[]): Promise<void>;
  removeItem(key: string): Promise<void>;
  setItem(key: string, value: string): Promise<void>;
}

type StoreDependencies = Readonly<{
  now: () => number;
  storage: SnapshotStorage;
}>;

type SnapshotIdentity = Readonly<{
  contractVersion: number;
  endpoint: SnapshotEndpoint;
  scope: MobileProductQueryScope;
}>;

export function createSnapshotStore({ now, storage }: StoreDependencies) {
  let operationTail: Promise<void> = Promise.resolve();
  const serialize = <Result>(operation: () => Promise<Result>) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  async function readUnlocked<Data>({
    contractVersion,
    endpoint,
    schema,
    scope,
    staleAfterMs,
  }: SnapshotIdentity & Readonly<{ schema: z.ZodType<Data>; staleAfterMs: number }>) {
    assertContractVersion(contractVersion);
    const approvedEndpoint = assertEndpoint(endpoint);
    const storageKey = snapshotKey(scope, approvedEndpoint, contractVersion);
    const raw = await storage.getItem(storageKey);
    if (raw === null) return null;

    const parsed = parseJson(raw);
    const envelope = storedSnapshotSchema.safeParse(parsed);
    if (
      !envelope.success ||
      envelope.data.contractVersion !== contractVersion ||
      envelope.data.endpoint !== approvedEndpoint ||
      envelope.data.userId !== scope.userId ||
      envelope.data.organizationId !== scope.organizationId ||
      envelope.data.savedAt > now()
    ) {
      await storage.removeItem(storageKey);
      return null;
    }

    const data = schema.safeParse(envelope.data.data);
    if (!data.success) {
      await storage.removeItem(storageKey);
      return null;
    }

    const ageMs = now() - envelope.data.savedAt;
    return {
      ageMs,
      data: data.data,
      savedAt: envelope.data.savedAt,
      stale: ageMs > staleAfterMs,
    };
  }

  return {
    save({ contractVersion, data, endpoint, scope }: SnapshotIdentity & { data: unknown }) {
      return serialize(async () => {
        assertContractVersion(contractVersion);
        assertScope(scope);
        const approvedEndpoint = assertEndpoint(endpoint);
        const storageKey = snapshotKey(scope, approvedEndpoint, contractVersion);
        const savedAt = now();
        const stored = {
          storageVersion: STORAGE_VERSION,
          contractVersion,
          endpoint: approvedEndpoint,
          userId: scope.userId,
          organizationId: scope.organizationId,
          savedAt,
          data,
        } as const;
        await storage.setItem(storageKey, JSON.stringify(stored));

        if (approvedEndpoint === 'bootstrap') {
          await storage.setItem(
            pointerKey(scope.userId, contractVersion),
            JSON.stringify({
              storageVersion: STORAGE_VERSION,
              contractVersion,
              userId: scope.userId,
              organizationId: scope.organizationId,
            }),
          );
        }

        return { savedAt, storageKey };
      });
    },
    read<Data>(
      args: SnapshotIdentity & Readonly<{ schema: z.ZodType<Data>; staleAfterMs: number }>,
    ) {
      return serialize(() => readUnlocked(args));
    },
    readLatestBootstrap<Data>({
      contractVersion,
      schema,
      staleAfterMs,
      userId,
    }: Readonly<{
      contractVersion: number;
      schema: z.ZodType<Data>;
      staleAfterMs: number;
      userId: string;
    }>) {
      return serialize(async () => {
        assertContractVersion(contractVersion);
        if (userId.length === 0) return null;
        const key = pointerKey(userId, contractVersion);
        const raw = await storage.getItem(key);
        if (raw === null) return null;
        const pointer = latestPointerSchema.safeParse(parseJson(raw));
        if (
          !pointer.success ||
          pointer.data.contractVersion !== contractVersion ||
          pointer.data.userId !== userId
        ) {
          await storage.removeItem(key);
          return null;
        }

        const scope = {
          userId,
          organizationId: pointer.data.organizationId,
        } satisfies MobileProductQueryScope;
        const snapshot = await readUnlocked({
          contractVersion,
          endpoint: 'bootstrap',
          schema,
          scope,
          staleAfterMs,
        });
        if (snapshot === null) {
          await storage.removeItem(key);
          return null;
        }
        return { scope, snapshot };
      });
    },
    clearScope(scope: MobileProductQueryScope) {
      assertScope(scope);
      return serialize(async () => {
        const keys = await storage.getAllKeys();
        const scopePrefix = `${STORAGE_PREFIX}:${encode(scope.userId)}:${encode(scope.organizationId)}:`;
        const removals = keys.filter((key) => key.startsWith(scopePrefix));
        const pointerPrefix = `${POINTER_PREFIX}:${encode(scope.userId)}:`;
        const pointerKeys = keys.filter((key) => key.startsWith(pointerPrefix));
        for (const key of pointerKeys) {
          const raw = await storage.getItem(key);
          const pointer = latestPointerSchema.safeParse(raw === null ? null : parseJson(raw));
          if (
            !pointer.success ||
            (pointer.data.userId === scope.userId &&
              pointer.data.organizationId === scope.organizationId)
          ) {
            removals.push(key);
          }
        }
        if (removals.length > 0) await storage.multiRemove([...new Set(removals)]);
      });
    },
  };
}

export type SnapshotStore = ReturnType<typeof createSnapshotStore>;

function assertEndpoint(endpoint: unknown): SnapshotEndpoint {
  const parsed = snapshotEndpointSchema.safeParse(endpoint);
  if (!parsed.success) throw new Error('Snapshot endpoint is not approved');
  return parsed.data;
}

function assertContractVersion(contractVersion: number) {
  if (!Number.isSafeInteger(contractVersion) || contractVersion <= 0) {
    throw new Error('Snapshot contract version must be a positive integer');
  }
}

function assertScope(scope: MobileProductQueryScope) {
  if (scope.userId.length === 0 || scope.organizationId.length === 0) {
    throw new Error('Snapshot scope must include a user and organization');
  }
}

function encode(value: string) {
  return encodeURIComponent(value);
}

function snapshotKey(
  scope: MobileProductQueryScope,
  endpoint: SnapshotEndpoint,
  contractVersion: number,
) {
  return `${STORAGE_PREFIX}:${encode(scope.userId)}:${encode(scope.organizationId)}:${endpoint}:c${contractVersion}`;
}

function pointerKey(userId: string, contractVersion: number) {
  return `${POINTER_PREFIX}:${encode(userId)}:c${contractVersion}`;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
