import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron-log', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
  commitLegacyHelperTakeover,
  finalizeLegacyHelperTakeover,
  legacyCommitCommands,
  legacyPrepareCommands,
  legacyRegistrationCleanupCommands,
  legacyStartupProbeCommand,
  legacyWindowsProcessProbeCommand,
  parseLegacyWindowsStartupProbe,
  prepareLegacyHelperTakeover,
  type LegacyCommand,
} from '../src/legacy-helper';
import { HelperHealthTimeoutError } from '../src/helper-supervisor';

const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');

describe('legacy helper staged takeover', () => {
  it('checks the exact process name without depending on WMI', () => {
    const command = legacyWindowsProcessProbeCommand();
    expect(command.command).toBe('powershell.exe');
    expect(command.args.at(-1)).toContain(
      "[Diagnostics.Process]::GetProcessesByName('ProcureMateCameraHelper')",
    );
    expect(command.args.at(-1)).not.toContain('Get-CimInstance');
    expect(parseLegacyWindowsStartupProbe('present')).toBe('present');
    expect(parseLegacyWindowsStartupProbe('')).toBe('unknown');
    expect(parseLegacyWindowsStartupProbe('unknown')).toBe('unknown');
  });

  it.skipIf(process.platform !== 'win32')(
    'executes the packaged Windows probe and obtains a conclusive process result',
    async () => {
      const command = legacyWindowsProcessProbeCommand();
      const result = await promisify(execFile)(command.command, command.args, {
        windowsHide: true,
        timeout: 30_000,
      });
      expect(['absent', 'present']).toContain(parseLegacyWindowsStartupProbe(result.stdout));
      expect(result.stderr).toBe('');
    },
    35_000,
  );

  it('uses a locale-independent Windows task probe for a missing legacy helper', () => {
    const command = legacyStartupProbeCommand('win32');
    const script = command?.args.at(-1) ?? '';

    expect(command?.command).toBe('powershell.exe');
    expect(script).toContain('HResult -band 0xffff');
    expect(script).toContain('$win32Error -eq 2');
    expect(script).not.toMatch(/cannot find|does not exist|system cannot find/i);
    expect(
      parseLegacyWindowsStartupProbe(
        'absent',
        'FEHLER: Das System kann die angegebene Datei nicht finden.',
      ),
    ).toBe('absent');
    expect(parseLegacyWindowsStartupProbe('unknown', 'Zugriff verweigert.')).toBe('unknown');
  });

  it('starts the embedded runtime only after the retired process is proven absent', () => {
    const safetyGate = mainSource.indexOf("legacyTakeover.processPresenceAfterStop !== 'absent'");
    const embeddedStart = mainSource.indexOf('embeddedHelper.start()', safetyGate);

    expect(safetyGate).toBeGreaterThanOrEqual(0);
    expect(embeddedStart).toBeGreaterThan(safetyGate);
    expect(mainSource.slice(safetyGate, embeddedStart)).toContain('} else {');
    expect(mainSource).toContain('new HelperSupervisor');
    expect(mainSource).not.toContain('left the older runtime untouched');
    expect(mainSource).toContain("legacyFallback = 'legacy_stop_required'");
    expect(mainSource).toContain('could not verify that the older Camera Helper stopped');
    expect(mainSource).toContain('did not restart the older external Camera Helper');
    expect(mainSource).toContain(
      'app.relaunch({ args: foregroundRelaunchArguments(process.argv) })',
    );
  });

  it('stops but does not delete the Windows startup owner during preparation', () => {
    expect(legacyPrepareCommands('win32')).toEqual([
      { command: 'schtasks.exe', args: ['/End', '/TN', 'ProcureMate Camera Helper'] },
      { command: 'taskkill.exe', args: ['/IM', 'ProcureMateCameraHelper.exe', '/T', '/F'] },
    ]);
    expect(legacyCommitCommands('win32')).toEqual([
      { command: 'schtasks.exe', args: ['/Delete', '/TN', 'ProcureMate Camera Helper', '/F'] },
    ]);
    expect(legacyRegistrationCleanupCommands('win32')).toEqual([
      {
        command: 'reg.exe',
        args: [
          'delete',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{8F3B6A21-4C7D-4E52-9B0A-6D2C1E4F7A93}_is1',
          '/f',
        ],
      },
    ]);
  });

  it('stops the macOS legacy process without defining a rollback command', () => {
    const home = path.join(path.sep, 'Users', 'alex');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.procuremate.camerahelper.plist');
    expect(legacyPrepareCommands('darwin', home, 501)).toEqual([
      { command: 'launchctl', args: ['bootout', 'gui/501', plist] },
      { command: 'pkill', args: ['-9', '-x', 'ProcureMateCameraHelper'] },
    ]);
    expect(mainSource).not.toContain("args: ['bootstrap'");
  });

  it('commits only after a successful staged preparation', async () => {
    const calls: LegacyCommand[] = [];
    const runCommand = vi.fn((command: LegacyCommand) => {
      calls.push(command);
      return Promise.resolve(true);
    });
    const takeover = await prepareLegacyHelperTakeover({
      platform: 'win32',
      runCommand,
      probeCommand: () => Promise.resolve('present'),
      probeProcess: () => Promise.resolve('absent'),
    });

    expect(takeover.startupPresence).toBe('present');
    expect(calls.at(-1)?.args).not.toContain('/Delete');
    await commitLegacyHelperTakeover(takeover, { runCommand });
    expect(calls).toContainEqual({
      command: 'schtasks.exe',
      args: ['/Delete', '/TN', 'ProcureMate Camera Helper', '/F'],
    });
    expect(calls.at(-1)).toEqual(legacyRegistrationCleanupCommands('win32')[0]);
  });

  it.each([
    ['timeout', 'ETIMEDOUT'],
    ['access denied', 'EACCES'],
  ] as const)(
    'stops and retires the exact Windows legacy startup when the probe has a %s error',
    async (_label, code) => {
      const runCommand = vi.fn(() => Promise.resolve(true));
      const probeError = Object.assign(new Error(code), { code });
      const takeover = await prepareLegacyHelperTakeover({
        platform: 'win32',
        runCommand,
        probeCommand: () => Promise.reject(probeError),
        probeProcess: () => Promise.resolve('absent'),
      });
      const replacement = {
        waitUntilHealthy: vi.fn(() => Promise.resolve()),
        stop: vi.fn(() => Promise.resolve()),
      };

      expect(takeover.startupPresence).toBe('unknown');
      expect(runCommand).toHaveBeenCalledWith({
        command: 'schtasks.exe',
        args: ['/End', '/TN', 'ProcureMate Camera Helper'],
      });
      await expect(
        finalizeLegacyHelperTakeover(takeover, replacement, { runCommand }),
      ).resolves.toBe('embedded_active');
      expect(runCommand).toHaveBeenCalledWith({
        command: 'schtasks.exe',
        args: ['/Delete', '/TN', 'ProcureMate Camera Helper', '/F'],
      });
      expect(replacement.waitUntilHealthy).toHaveBeenCalled();
      expect(replacement.stop).not.toHaveBeenCalled();
    },
  );

  it('attempts exact macOS retirement when the plist probe is permission denied', async () => {
    const runCommand = vi.fn(() => Promise.resolve(true));
    const renamePath = vi.fn(() => Promise.resolve(true));
    const permissionError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const takeover = await prepareLegacyHelperTakeover({
      platform: 'darwin',
      homeDirectory: path.join(path.sep, 'Users', 'alex'),
      uid: 501,
      runCommand,
      probePath: () => Promise.reject(permissionError),
      probeProcess: () => Promise.resolve('absent'),
    });
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    };

    expect(takeover.startupPresence).toBe('unknown');
    expect(runCommand).toHaveBeenCalledTimes(2);
    await expect(
      finalizeLegacyHelperTakeover(takeover, replacement, { runCommand, renamePath }),
    ).resolves.toBe('embedded_active');
    expect(renamePath).toHaveBeenCalled();
    expect(replacement.waitUntilHealthy).toHaveBeenCalled();
    expect(replacement.stop).not.toHaveBeenCalled();
  });

  it('removes legacy startup only after authenticated replacement health', async () => {
    const events: string[] = [];
    const runCommand = vi.fn((command: LegacyCommand) => {
      if (command.args.includes('/Delete')) events.push('startup-disabled');
      if (command.command === 'reg.exe') events.push('registration-removed');
      return Promise.resolve(true);
    });
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => {
        events.push('healthy');
        return Promise.resolve();
      }),
      stop: vi.fn(() => Promise.resolve()),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'embedded_active',
    );
    expect(events).toEqual(['healthy', 'startup-disabled', 'registration-removed']);
    expect(replacement.stop).not.toHaveBeenCalled();
  });

  it('keeps a healthy embedded runtime when legacy startup cleanup needs retry', async () => {
    const events: string[] = [];
    const runCommand = vi.fn((command: LegacyCommand) => {
      if (command.args.includes('/Delete')) {
        events.push('startup-delete-failed');
        return Promise.resolve(false);
      }
      if (command.command === 'reg.exe') events.push('registration-removed');
      return Promise.resolve(true);
    });
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => {
        events.push('healthy');
        return Promise.resolve();
      }),
      stop: vi.fn(() => {
        events.push('stop');
        return Promise.resolve();
      }),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'legacy_cleanup_required',
    );
    expect(events).toEqual(['healthy', 'startup-delete-failed']);
    expect(runCommand).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'reg.exe' }));
    expect(replacement.stop).not.toHaveBeenCalled();
  });

  it('treats legacy registration cleanup as idempotent after startup is disabled', async () => {
    const runCommand = vi.fn((command: LegacyCommand) =>
      Promise.resolve(command.command !== 'reg.exe'),
    );
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'embedded_active',
    );
    expect(runCommand).toHaveBeenCalledWith(legacyRegistrationCleanupCommands('win32')[0]);
    expect(runCommand.mock.calls.some(([command]) => command.args.includes('/Run'))).toBe(false);
    expect(replacement.stop).not.toHaveBeenCalled();
  });

  it('leaves a fresh install running without imposing the migration health deadline', async () => {
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'absent' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.reject(new Error('should not be called'))),
      stop: vi.fn(() => Promise.resolve()),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement)).resolves.toBe(
      'embedded_active',
    );
    expect(replacement.waitUntilHealthy).not.toHaveBeenCalled();
    expect(replacement.stop).not.toHaveBeenCalled();
  });

  it('stops a failed replacement and retires legacy startup without restoring it', async () => {
    const events: string[] = [];
    const runCommand = vi.fn((command: LegacyCommand) => {
      if (command.args.includes('/Delete')) events.push('retire');
      return Promise.resolve(true);
    });
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() =>
        Promise.reject(new Error('replacement did not become healthy')),
      ),
      stop: vi.fn(() => {
        events.push('stop');
        return Promise.resolve();
      }),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'no_runtime',
    );
    expect(events).toEqual(['stop', 'retire']);
    expect(runCommand).toHaveBeenCalledWith(legacyRegistrationCleanupCommands('win32')[0]);
    expect(runCommand.mock.calls.some(([command]) => command.args.includes('/Run'))).toBe(false);
  });

  it('retires legacy startup but keeps a text-only replacement provisioning after timeout', async () => {
    const events: string[] = [];
    const runCommand = vi.fn((command: LegacyCommand) => {
      if (command.args.includes('/Delete')) events.push('retire');
      return Promise.resolve(true);
    });
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.reject(new HelperHealthTimeoutError())),
      stop: vi.fn(() => {
        events.push('stop');
        return Promise.resolve();
      }),
    };

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'embedded_degraded',
    );
    expect(events).toEqual(['retire']);
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith(legacyRegistrationCleanupCommands('win32')[0]);
    expect(runCommand.mock.calls.some(([command]) => command.args.includes('/Run'))).toBe(false);
  });

  it('reports no runtime when embedded startup and legacy retirement both fail', async () => {
    const takeover = {
      platform: 'win32' as const,
      homeDirectory: 'C:\\Users\\alex',
      uid: 0,
      startupPresence: 'present' as const,
      processPresenceAfterStop: 'absent' as const,
    };
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.reject(new Error('replacement failed'))),
      stop: vi.fn(() => Promise.resolve()),
    };
    const runCommand = vi.fn((_command: LegacyCommand) => Promise.resolve(false));

    await expect(finalizeLegacyHelperTakeover(takeover, replacement, { runCommand })).resolves.toBe(
      'no_runtime',
    );
    expect(runCommand).toHaveBeenCalledWith({
      command: 'schtasks.exe',
      args: ['/Delete', '/TN', 'ProcureMate Camera Helper', '/F'],
    });
    expect(runCommand.mock.calls.some(([command]) => command.args.includes('/Run'))).toBe(false);
  });

  it('blocks replacement startup when the retired process is still present', async () => {
    const runCommand = vi.fn(() => Promise.resolve(false));
    const takeover = await prepareLegacyHelperTakeover({
      platform: 'win32',
      runCommand,
      probeCommand: () => Promise.resolve('absent'),
      probeProcess: () => Promise.resolve('present'),
    });
    const replacement = {
      waitUntilHealthy: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    };

    expect(takeover.processPresenceAfterStop).toBe('present');
    await expect(finalizeLegacyHelperTakeover(takeover, replacement)).resolves.toBe(
      'legacy_stop_required',
    );
    expect(replacement.waitUntilHealthy).not.toHaveBeenCalled();
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith({
      command: 'taskkill.exe',
      args: ['/IM', 'ProcureMateCameraHelper.exe', '/T', '/F'],
    });
  });
});
