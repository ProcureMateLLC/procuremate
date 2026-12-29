import AsyncStorage from '@react-native-async-storage/async-storage';

import { uploadCapture } from '../api/upload';
import { getConnectivity, observeConnectivity } from '../device/network';
import type { MobileProductQueryScope } from '../query/query-key';
import { createDefaultCaptureFileStore } from './capture-files';
import {
  CaptureQueueStartupCancelledError,
  createCaptureQueue,
  startCaptureQueueOrchestrator,
  type CaptureQueue,
} from './capture-queue';

let runtimeQueue: CaptureQueue | null = null;
type RuntimeLifecycle = {
  controller: AbortController;
  generation: number;
  orchestrator: Awaited<ReturnType<typeof startCaptureQueueOrchestrator>> | null;
};

const runtimeLifecycles = new Map<string, Set<RuntimeLifecycle>>();
const runtimeGenerations = new Map<string, number>();
const purgingScopes = new Set<string>();

export function getRuntimeCaptureQueue(): CaptureQueue {
  if (runtimeQueue !== null) return runtimeQueue;
  runtimeQueue = createCaptureQueue({
    createId,
    files: createDefaultCaptureFileStore(),
    now: Date.now,
    storage: AsyncStorage,
    uploadCapture,
  });
  return runtimeQueue;
}

export async function purgeRuntimeCaptureScope(scope: MobileProductQueryScope): Promise<void> {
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
    await getRuntimeCaptureQueue().purgeScope(scope);
  } finally {
    if (runtimeGenerations.get(key) === purgeGeneration) purgingScopes.delete(key);
  }
}

export async function startRuntimeCaptureQueue(scope: MobileProductQueryScope) {
  const key = scopeKey(scope);
  if (purgingScopes.has(key)) throw new CaptureQueueStartupCancelledError();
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
      throw new CaptureQueueStartupCancelledError();
    }
  };

  let orchestrator: Awaited<ReturnType<typeof startCaptureQueueOrchestrator>>;
  try {
    assertCurrent();
    orchestrator = await startCaptureQueueOrchestrator({
      getConnectivity,
      observeConnectivity,
      queue: getRuntimeCaptureQueue(),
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

  const wrapped = {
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
  return wrapped;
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
    const value = character === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}
