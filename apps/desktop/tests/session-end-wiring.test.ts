import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');

function section(start: string, end: string): string {
  const from = mainSource.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = mainSource.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return mainSource.slice(from, to);
}

describe('Desktop session-end wiring', () => {
  it('attaches both Windows handlers for every window before startup creates one', () => {
    const attachment = mainSource.indexOf("app.on('browser-window-created'");
    expect(attachment).toBeGreaterThanOrEqual(0);
    expect(attachment).toBeLessThan(mainSource.indexOf('app.whenReady().then'));
    const handlers = section('function attachSessionEndHandlers(', 'function requestSignalQuit(');
    expect(handlers).toContain("window.on('query-session-end'");
    expect(handlers).toContain("window.on('session-end'");
    expect(handlers).toContain('sessionEndStopReason(event.reasons)');
    expect(handlers).toContain('{ armResume: true }');
    expect(handlers).toContain('{ armResume: false }');
    expect(handlers).toContain('sessionEnd.ended()');
    expect(handlers).not.toContain('preventDefault');
    expect(handlers).not.toContain('prepareForShutdown(');
  });

  it('keeps session-end stop and resume independent of the memoized quit drain', () => {
    const coordinator = section(
      'const sessionEnd = new SessionEndCoordinator(',
      'function attachSessionEndHandlers(',
    );
    expect(coordinator).toContain('helper?.stop(reason)');
    expect(coordinator).toContain('helper?.start()');
    expect(coordinator).toContain('flushProductSession');
    expect(coordinator).toContain('isQuitting: () => quitting');
    expect(coordinator).toContain('drainState: () => quitDrain.getState()');
    expect(coordinator).not.toContain('prepareForShutdown');
    const preparation = section('function prepareForShutdown(', 'function hideWindowsForShutdown(');
    expect(preparation).toContain('shutdownPreparation ??=');
    expect(preparation).toContain('helper?.stop(reason)');
  });

  it('signals and legacy relaunches cancel resumption and select their stop reasons', () => {
    const signal = section('function requestSignalQuit(', "process.once('SIGTERM'");
    expect(signal).toContain("pendingStopReason = 'signal'");
    expect(signal).toContain('sessionEnd.cancel()');
    const restart = section('function restartCameraMonitoring(', 'function showWindow(');
    expect(restart).toContain("pendingStopReason = 'restart'");
    expect(restart).toContain('sessionEnd.cancel()');
  });

  it('tray and menu quits cancel resumption and use app_quit', () => {
    const tray = section('requestQuit: () => {', 'let updaterReleasedCloseGuard');
    const menu = section('quit: () => {', 'configureSessionSecurity();');
    for (const quit of [tray, menu]) {
      expect(quit).toContain("pendingStopReason = 'app_quit'");
      expect(quit).toContain('sessionEnd.cancel()');
    }
  });

  it('updater cancellation resets its reason if installation fails', () => {
    const update = section('setupUpdater(', "app.on('activate'");
    expect(update).toContain('sessionEnd.cancel()');
    expect(update).toContain("prepareForShutdown('update')");
    const recovery = update.slice(update.indexOf('onInstallFailed:'));
    expect(recovery).toContain("pendingStopReason = 'app_quit'");
    expect(recovery).toContain('shutdownPreparation = null');
  });

  it('before-quit forwards the pending reason through the single drain', () => {
    const beforeQuit = section("app.on('before-quit'", "process.on('uncaughtException'");
    expect(beforeQuit).toContain('sessionEnd.cancel()');
    expect(beforeQuit).toContain('prepareForShutdown(pendingStopReason)');
  });

  it('Linux and macOS shutdown never arm a resume timer', () => {
    const shutdown = section("powerMonitor.on('shutdown'", "powerMonitor.on('suspend'");
    expect(shutdown).toContain("pendingStopReason = 'system_shutdown'");
    expect(shutdown).toContain("sessionEnd.begin('system_shutdown', { armResume: false })");
    expect(shutdown).not.toContain('preventDefault');
    expect(shutdown).not.toContain('armResume: true');
    expect(mainSource).toContain("process.platform === 'darwin' || process.platform === 'linux'");
  });
});

describe('shutdown ownership while startup or an update is pending', () => {
  it('does not recover a failed update after a different shutdown took ownership', () => {
    const recovery = section('onInstallFailed: () => {', 'showWindow();');
    expect(recovery).toContain("pendingStopReason !== 'update'");
    expect(recovery.indexOf("pendingStopReason !== 'update'")).toBeLessThan(
      recovery.indexOf('quitting = false'),
    );
  });

  it('defers legacy takeover startup until a cancelled session resumes', () => {
    const startup = section(
      'const legacyTakeover = await prepareLegacyHelperTakeover();',
      'publishHelperStatus();',
    );
    expect(startup).toContain('await sessionEnd.waitUntilResumed()');
    expect(startup.indexOf('await sessionEnd.waitUntilResumed()')).toBeLessThan(
      startup.indexOf('if (quitting) return'),
    );
    expect(startup.indexOf('if (quitting) return')).toBeLessThan(
      startup.indexOf('new HelperSupervisor('),
    );
  });
});

describe('session drain retains the current monitoring owner', () => {
  it('lets the cancellation timer own restart while update recovery restores the UI', () => {
    const recovery = section('onInstallFailed: () => {', 'showWindow();');
    expect(recovery).toContain('!sessionEnd.isActive()');
    expect(recovery.indexOf('!sessionEnd.isActive()')).toBeLessThan(
      recovery.indexOf('helper.start()'),
    );
    const restart = section('function restartCameraMonitoring(', 'function showWindow(');
    expect(restart).toContain('quitting || sessionEnd.isActive()');
  });

  it('retries legacy takeover health only after a cancelled session resumes', () => {
    const takeover = section('if (embeddedHelper) {', 'rebuildTray = setupTray(');
    expect(takeover).toContain('sessionEnd.waitForHelperHealth(');
    expect(takeover).toContain('replacement.waitUntilHealthy(timeoutMs)');
    expect(takeover).toContain('stop: () => replacement.stop()');
  });
});
