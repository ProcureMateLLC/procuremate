import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');
const preloadSource = readFileSync(path.resolve(__dirname, '../src/preload.ts'), 'utf8');

describe('desktop workspace-switch contract', () => {
  it('keeps confirmation in the native main process before the private helper operation', () => {
    const handler = mainSource.indexOf("ipcMain.handle('camera:switch-workspace'");
    const confirmation = mainSource.indexOf('dialog.showMessageBox', handler);
    const mutation = mainSource.indexOf('helper.switchWorkspace()', handler);

    expect(handler).toBeGreaterThanOrEqual(0);
    expect(confirmation).toBeGreaterThan(handler);
    expect(mutation).toBeGreaterThan(confirmation);
    expect(preloadSource).toContain(
      "ipcRenderer.invoke('camera:switch-workspace') as Promise<CameraHelperStatus>",
    );
  });

  it('keeps fail-safe migration recovery actionable without restarting legacy monitoring', () => {
    expect(mainSource).toContain('legacyFallback = outcome');
    expect(mainSource).toContain('function restartCameraMonitoring()');
    expect(mainSource).toContain(
      'app.relaunch({ args: foregroundRelaunchArguments(process.argv) })',
    );
    expect(mainSource).toContain("ipcMain.handle('camera:restart'");
    expect(mainSource).toContain('restartHelper: restartCameraMonitoring');
    expect(mainSource).toContain("webContents.send('camera:update', currentHelperStatus())");
    expect(mainSource).toContain('did not restart the older external Camera Helper');
    expect(mainSource).toContain('No camera monitoring is running');
    expect(mainSource).not.toContain('legacy monitoring was restored');
  });

  it('does not let start-at-login marker failures abort desktop initialization', () => {
    const start = mainSource.indexOf('function configureFirstLaunchStartup()');
    const end = mainSource.indexOf('function registerIpc()', start);
    const startupBlock = mainSource.slice(start, end);

    expect(startupBlock).toContain('try {');
    expect(startupBlock).toContain('catch (error)');
    expect(startupBlock).toContain("log.warn('[startup] could not configure start-at-login'");
  });
});
