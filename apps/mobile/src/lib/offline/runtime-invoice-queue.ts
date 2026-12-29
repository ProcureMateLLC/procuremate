import AsyncStorage from '@react-native-async-storage/async-storage';

import { extractInvoiceFile } from '../api/invoice-intake';
import { getConnectivity, observeConnectivity } from '../device/network';
import type { MobileProductQueryScope } from '../query/query-key';
import { createDefaultInvoiceFileStore } from './invoice-files';
import {
  InvoiceQueueStartupCancelledError,
  createInvoiceQueue,
  startInvoiceQueueOrchestrator,
  type InvoiceQueue,
} from './invoice-queue';

// The same purge-vs-startup hardening as runtime-capture-queue.ts, ported
// verbatim: generations + purgingScopes + an AbortSignal threaded into the
// orchestrator. Without it, a startRuntimeInvoiceQueue already in flight when
// sign-out purged the scope would finish afterwards and register a live
// orchestrator for the signed-out scope.
let runtimeQueue: InvoiceQueue | null = null;
type RuntimeLifecycle = {
  controller: AbortController;
  generation: number;
  orchestrator: Awaited<ReturnType<typeof startInvoiceQueueOrchestrator>> | null;
};

const runtimeLifecycles = new Map<string, Set<RuntimeLifecycle>>();
const runtimeGenerations = new Map<string, number>();
const purgingScopes = new Set<string>();

export function getRuntimeInvoiceQueue(): InvoiceQueue {
  runtimeQueue ??= createInvoiceQueue({
    createId,
    extractInvoice: extractInvoiceFile,
    files: createDefaultInvoiceFileStore(),
    now: Date.now,
    storage: AsyncStorage,
  });
  return runtimeQueue;
}

export async function purgeRuntimeInvoiceScope(scope: MobileProductQueryScope): Promise<void> {
  const key = scopeKey(scope);
  const purgeGeneration = nextGeneration(key);
  purgingScopes.add(key);
  const lifecycles = runtimeLifecycles.get(key);
  runtimeLifecycles.delete(key);
  for (const lifecycle of lifecycles ?? []) {
    lifecycle.controller.abort();
    lifecycle.orchestrator?.remove();
  }
  try {
    await getRuntimeInvoiceQueue().purgeScope(scope);
  } finally {
    if (runtimeGenerations.get(key) === purgeGeneration) purgingScopes.delete(key);
  }
}

export async function startRuntimeInvoiceQueue(scope: MobileProductQueryScope) {
  const key = scopeKey(scope);
  if (purgingScopes.has(key)) throw new InvoiceQueueStartupCancelledError();
  const active = runtimeLifecycles.get(key) ?? new Set<RuntimeLifecycle>();
  const lifecycle: RuntimeLifecycle = {
    controller: new AbortController(),
    generation: currentGeneration(key),
    orchestrator: null,
  };
  active.add(lifecycle);
  runtimeLifecycles.set(key, active);
  const assertCurrent = () => {
    if (
      lifecycle.controller.signal.aborted ||
      lifecycle.generation !== currentGeneration(key) ||
      !active.has(lifecycle)
    ) {
      throw new InvoiceQueueStartupCancelledError();
    }
  };

  let orchestrator: Awaited<ReturnType<typeof startInvoiceQueueOrchestrator>>;
  try {
    assertCurrent();
    orchestrator = await startInvoiceQueueOrchestrator({
      getConnectivity,
      observeConnectivity,
      queue: getRuntimeInvoiceQueue(),
      scope,
      signal: lifecycle.controller.signal,
    });
    assertCurrent();
    lifecycle.orchestrator = orchestrator;
    assertCurrent();
  } catch (error) {
    lifecycle.controller.abort();
    lifecycle.orchestrator?.remove();
    active.delete(lifecycle);
    if (active.size === 0 && runtimeLifecycles.get(key) === active) {
      runtimeLifecycles.delete(key);
    }
    throw error;
  }

  return {
    remove: () => {
      lifecycle.controller.abort();
      orchestrator.remove();
      active.delete(lifecycle);
      if (active.size === 0 && runtimeLifecycles.get(key) === active) {
        runtimeLifecycles.delete(key);
      }
    },
    whenIdle: orchestrator.whenIdle,
  };
}

function currentGeneration(key: string): number {
  return runtimeGenerations.get(key) ?? 0;
}

function nextGeneration(key: string): number {
  const generation = currentGeneration(key) + 1;
  runtimeGenerations.set(key, generation);
  return generation;
}

function scopeKey(scope: MobileProductQueryScope): string {
  return `${scope.userId}:${scope.organizationId}`;
}

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    return (character === 'x' ? random : (random & 0x3) | 0x8).toString(16);
  });
}
