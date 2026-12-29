import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopApi } from '../src/contracts';

// Execute the shipped preload, including its Electron calls, with a renderer's
// origin/arguments. No DOM or app API mock gets to decide which origin is trusted.
const preload = ts.transpileModule(
  readFileSync(path.resolve(__dirname, '../src/preload.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const productOrigin = 'https://www.procuremateai.com';
const bridgeOrigin = 'http://127.0.0.1:47615';

function runPreload(origin: string, mainFrame = true, configured = true) {
  const exposed = new Map<string, unknown>();
  const invoke = vi.fn().mockResolvedValue(undefined);
  const on = vi.fn();
  const removeListener = vi.fn();
  runInNewContext(preload, {
    exports: {},
    require: (module: string) => {
      if (module !== 'electron') throw new Error(`Unexpected preload dependency: ${module}`);
      return {
        contextBridge: {
          exposeInMainWorld: (key: string, value: unknown) => exposed.set(key, value),
        },
        ipcRenderer: { invoke, on, removeListener },
      };
    },
    process: {
      isMainFrame: mainFrame,
      platform: 'win32',
      argv: configured
        ? [
            `--procuremate-app-origin=${productOrigin}`,
            `--procuremate-bridge-origin=${bridgeOrigin}`,
          ]
        : [],
    },
    window: { location: { origin }, addEventListener: vi.fn() },
  });
  return { exposed, invoke, on, removeListener };
}

describe('origin-gated desktop preload', () => {
  it('provides camera setup in the trusted product renderer', async () => {
    const { exposed, invoke } = runPreload(productOrigin);
    const api = exposed.get('electronAPI') as DesktopApi;
    expect(exposed.get('procuremateDesktopSetup')).toBe(true);
    await api.openCameraSetup();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('camera:setup');
  });

  it('passes only the camera ID and cleans up the live-reset subscription', async () => {
    const { exposed, invoke, on, removeListener } = runPreload(productOrigin);
    const api = exposed.get('electronAPI') as DesktopApi;
    const cameraId = '22222222-2222-4222-8222-222222222222';
    await api.getCameraLiveFrame(cameraId);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('camera:live-frame', cameraId);
    const callback = vi.fn();
    const unsubscribe = api.onCameraLiveReset(callback);
    const listener = on.mock.calls.find(
      ([channel]) => channel === 'camera:live-reset',
    )?.[1] as () => void;
    listener();
    expect(callback).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(removeListener).toHaveBeenCalledExactlyOnceWith('camera:live-reset', listener);
  });

  describe('window visibility', () => {
    function subscribe(answer: Promise<unknown>) {
      const preload = runPreload(productOrigin);
      const api = preload.exposed.get('electronAPI') as DesktopApi;
      preload.invoke.mockReturnValueOnce(answer);
      const callback = vi.fn();
      const unsubscribe = api.onWindowVisibility(callback);
      const listener = preload.on.mock.calls.find(
        ([channel]) => channel === 'window:visibility',
      )?.[1] as (event: unknown, shown: unknown) => void;
      return { ...preload, callback, unsubscribe, listener };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('gives the current answer first, then each change, and cleans up', async () => {
      const { invoke, callback, unsubscribe, listener, removeListener } = subscribe(
        Promise.resolve(false),
      );
      expect(invoke).toHaveBeenCalledExactlyOnceWith('window:visibility');
      await settle();
      listener({}, true);
      listener({}, 'yes');
      expect(callback.mock.calls).toEqual([[false], [true]]);
      unsubscribe();
      expect(removeListener).toHaveBeenCalledExactlyOnceWith('window:visibility', listener);
    });

    it('keeps a change that arrives before the first answer, which is older', async () => {
      let answer!: (shown: unknown) => void;
      const { callback, listener } = subscribe(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      listener({}, false);
      answer(true);
      await settle();
      expect(callback.mock.calls).toEqual([[false]]);
    });

    it('counts a question Desktop could not answer as shown, so the page reads as before', async () => {
      const { callback } = subscribe(Promise.reject(new Error('untrusted IPC sender')));
      await settle();
      expect(callback.mock.calls).toEqual([[true]]);
    });

    it('says nothing after the page stops listening', async () => {
      let answer!: (shown: unknown) => void;
      const { callback, unsubscribe } = subscribe(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      unsubscribe();
      answer(false);
      await settle();
      expect(callback).not.toHaveBeenCalled();
    });
  });

  it('exposes event picture reads only through the trusted preload', async () => {
    const { exposed, invoke } = runPreload(productOrigin);
    const api = exposed.get('electronAPI') as DesktopApi;
    await api.getCameraEvidence('agent', 'event', 0);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('camera:evidence', 'agent', 'event', 0);
  });

  it('gives local setup and evidence only a desktop marker', () => {
    const { exposed, invoke, on } = runPreload(bridgeOrigin);
    expect([...exposed.entries()]).toEqual([['procuremateDesktopSetup', true]]);
    expect(invoke).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:47616',
    'http://localhost:47615',
    'https://www.procuremateai.com.attacker.test',
    'https://accounts.google.com',
    'null',
  ])('does not expose desktop capabilities to %s', (origin) => {
    expect(runPreload(origin).exposed.size).toBe(0);
  });

  it('fails closed without main-supplied origins', () => {
    expect(runPreload(productOrigin, true, false).exposed.size).toBe(0);
  });

  it.each([productOrigin, bridgeOrigin])(
    'does not grant capabilities to an embedded frame at %s',
    (origin) => {
      expect(runPreload(origin, false).exposed.size).toBe(0);
    },
  );
});
