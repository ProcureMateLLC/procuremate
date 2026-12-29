import { execFile } from 'node:child_process';
import { access, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import log from 'electron-log';

const execFileAsync = promisify(execFile);
const LEGACY_WINDOWS_TASK = 'ProcureMate Camera Helper';
const LEGACY_WINDOWS_UNINSTALL_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{8F3B6A21-4C7D-4E52-9B0A-6D2C1E4F7A93}_is1';
const LEGACY_MAC_LABEL = 'com.procuremate.camerahelper.plist';
const LEGACY_TAKEOVER_HEALTH_TIMEOUT_MS = 30_000;

export interface LegacyCommand {
  command: string;
  args: string[];
}

export interface LegacyTakeover {
  platform: NodeJS.Platform;
  homeDirectory: string;
  uid: number;
  startupPresence: LegacyStartupPresence;
  processPresenceAfterStop: LegacyStartupPresence;
}

export type LegacyStartupPresence = 'absent' | 'present' | 'unknown';

export interface LegacyTakeoverOptions {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  uid?: number;
  runCommand?: (command: LegacyCommand) => Promise<boolean>;
  probeCommand?: (command: LegacyCommand) => Promise<LegacyStartupPresence>;
  probePath?: (target: string) => Promise<LegacyStartupPresence>;
  probeProcess?: (platform: NodeJS.Platform) => Promise<LegacyStartupPresence>;
  renamePath?: (source: string, destination: string) => Promise<boolean>;
}

export interface EmbeddedHelperReplacement {
  waitUntilHealthy(timeoutMs: number): Promise<unknown>;
  stop(): Promise<void>;
}

export type LegacyTakeoverOutcome =
  | 'embedded_active'
  | 'embedded_degraded'
  | 'legacy_cleanup_required'
  | 'legacy_stop_required'
  | 'no_runtime';

function isHelperHealthTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'helper_health_timeout'
  );
}

function macPlist(homeDirectory: string): string {
  return path.join(homeDirectory, 'Library', 'LaunchAgents', LEGACY_MAC_LABEL);
}

async function defaultRunCommand(item: LegacyCommand): Promise<boolean> {
  try {
    await execFileAsync(item.command, item.args, { windowsHide: true, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function defaultProbeCommand(item: LegacyCommand): Promise<LegacyStartupPresence> {
  try {
    const result = await execFileAsync(item.command, item.args, {
      windowsHide: true,
      timeout: 10_000,
    });
    return parseLegacyWindowsStartupProbe(result.stdout, result.stderr);
  } catch {
    return 'unknown';
  }
}

async function defaultProbePath(target: string): Promise<LegacyStartupPresence> {
  try {
    await access(target);
    return 'present';
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    return code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

async function defaultProbeProcess(platform: NodeJS.Platform): Promise<LegacyStartupPresence> {
  if (platform === 'win32') {
    const item = legacyWindowsProcessProbeCommand();
    try {
      const result = await execFileAsync(item.command, item.args, {
        windowsHide: true,
        timeout: 30_000,
      });
      return parseLegacyWindowsStartupProbe(result.stdout, result.stderr);
    } catch (error) {
      // Keep the reason: an inconclusive probe must block takeover, but a
      // timeout must be distinguishable from a process that is still running.
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      log.error('[camera] legacy process probe failed', {
        code: failure.code ?? 'unknown',
        timedOut: failure.killed === true,
      });
      return 'unknown';
    }
  }

  if (platform === 'darwin') {
    try {
      const result = await execFileAsync('pgrep', ['-x', 'ProcureMateCameraHelper'], {
        timeout: 10_000,
      });
      return result.stdout.trim() ? 'present' : 'unknown';
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      return code === 1 ? 'absent' : 'unknown';
    }
  }

  return 'absent';
}

export function legacyWindowsProcessProbeCommand(): LegacyCommand {
  // Only process presence is needed. CIM depends on the WMI service and can
  // exceed the startup deadline on a fresh Windows machine. Native process
  // enumeration neither starts WMI nor needs access to executable paths.
  // GetProcessesByName takes the exact process name without the .exe suffix.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    "  $processes = @([Diagnostics.Process]::GetProcessesByName('ProcureMateCameraHelper'))",
    "  if ($processes.Count -eq 0) { [Console]::Out.Write('absent') } else { [Console]::Out.Write('present') }",
    '  foreach ($process in $processes) { $process.Dispose() }',
    '} catch {',
    '  [Console]::Error.Write($_.Exception.GetType().Name)',
    "  [Console]::Out.Write('unknown')",
    '}',
  ].join('; ');
  return {
    command: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
  };
}

async function defaultRenamePath(source: string, destination: string): Promise<boolean> {
  try {
    await rename(source, destination);
    return true;
  } catch {
    return false;
  }
}

export function legacyStartupProbeCommand(platform: NodeJS.Platform): LegacyCommand | null {
  if (platform !== 'win32') return null;

  // Task Scheduler localizes schtasks.exe's missing-task error, so parsing its
  // stderr strands fresh installs on non-English Windows. The COM API exposes
  // the locale-independent Win32 HRESULT instead: ERROR_FILE_NOT_FOUND (2)
  // means absent, while access denied and every other failure remain unknown.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    "  $service = New-Object -ComObject 'Schedule.Service'",
    '  $service.Connect()',
    "  $folder = $service.GetFolder('\\')",
    '  try {',
    `    $null = $folder.GetTask('${LEGACY_WINDOWS_TASK}')`,
    "    [Console]::Out.Write('present')",
    '  } catch {',
    '    $win32Error = $_.Exception.HResult -band 0xffff',
    "    if ($win32Error -eq 2) { [Console]::Out.Write('absent') } else { [Console]::Out.Write('unknown') }",
    '  }',
    '} catch {',
    "  [Console]::Out.Write('unknown')",
    '}',
  ].join('; ');
  return {
    command: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
  };
}

export function parseLegacyWindowsStartupProbe(
  stdout: string,
  _localizedStderr = '',
): LegacyStartupPresence {
  const result = stdout.trim();
  return result === 'present' || result === 'absent' ? result : 'unknown';
}

export function legacyPrepareCommands(
  platform: NodeJS.Platform,
  homeDirectory = os.homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
): LegacyCommand[] {
  if (platform === 'win32') {
    return [
      { command: 'schtasks.exe', args: ['/End', '/TN', LEGACY_WINDOWS_TASK] },
      { command: 'taskkill.exe', args: ['/IM', 'ProcureMateCameraHelper.exe', '/T', '/F'] },
    ];
  }

  if (platform === 'darwin') {
    return [
      { command: 'launchctl', args: ['bootout', `gui/${uid}`, macPlist(homeDirectory)] },
      { command: 'pkill', args: ['-9', '-x', 'ProcureMateCameraHelper'] },
    ];
  }

  return [];
}

export function legacyCommitCommands(platform: NodeJS.Platform): LegacyCommand[] {
  return platform === 'win32'
    ? [{ command: 'schtasks.exe', args: ['/Delete', '/TN', LEGACY_WINDOWS_TASK, '/F'] }]
    : [];
}

export function legacyRegistrationCleanupCommands(platform: NodeJS.Platform): LegacyCommand[] {
  return platform === 'win32'
    ? [
        {
          command: 'reg.exe',
          args: ['delete', LEGACY_WINDOWS_UNINSTALL_KEY, '/f'],
        },
      ]
    : [];
}

/**
 * Stop the standalone helper before the embedded runtime starts. The exact
 * startup owner is retired after the embedded process reaches its authenticated
 * health boundary. If the probe itself is inconclusive, stop the exact legacy
 * task/process names anyway; two runtimes must never watch the same camera
 * merely because a local metadata probe failed.
 */
export async function prepareLegacyHelperTakeover(
  options: LegacyTakeoverOptions = {},
): Promise<LegacyTakeover> {
  const platform = options.platform ?? process.platform;
  const homeDirectory = options.homeDirectory ?? os.homedir();
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const runCommand = options.runCommand ?? defaultRunCommand;
  const probeCommand = options.probeCommand ?? defaultProbeCommand;
  const probePath = options.probePath ?? defaultProbePath;
  const probeProcess = options.probeProcess ?? defaultProbeProcess;
  const probe = legacyStartupProbeCommand(platform);
  let startupPresence: LegacyStartupPresence;
  try {
    startupPresence =
      platform === 'darwin'
        ? await probePath(macPlist(homeDirectory))
        : probe
          ? await probeCommand(probe)
          : 'absent';
  } catch (error) {
    startupPresence = 'unknown';
    log.warn('[camera] legacy startup probe failed; exact stop will still be attempted', error);
  }

  // A manually launched legacy process can exist without its scheduled task or
  // LaunchAgent. Stop by the exact retired process name on every launch, before
  // the embedded binary exists, then verify absence independently instead of
  // trusting locale-sensitive command exit codes ("task not running" and
  // "process not found" are safe non-zero results).
  for (const item of legacyPrepareCommands(platform, homeDirectory, uid)) {
    await runCommand(item);
  }
  let processPresenceAfterStop: LegacyStartupPresence;
  try {
    processPresenceAfterStop = await probeProcess(platform);
  } catch (error) {
    processPresenceAfterStop = 'unknown';
    log.error('[camera] could not verify that the legacy camera process stopped', error);
  }
  if (processPresenceAfterStop !== 'absent') {
    log.error(
      `[camera] legacy camera process stop was not proven (${processPresenceAfterStop}); embedded startup is blocked`,
    );
  }

  return { platform, homeDirectory, uid, startupPresence, processPresenceAfterStop };
}

export async function commitLegacyHelperTakeover(
  takeover: LegacyTakeover,
  options: LegacyTakeoverOptions = {},
): Promise<void> {
  if (takeover.startupPresence === 'absent') return;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const renamePath = options.renamePath ?? defaultRenamePath;

  if (takeover.platform === 'darwin') {
    const plist = macPlist(takeover.homeDirectory);
    const renamed = await renamePath(plist, `${plist}.disabled-by-procuremate-desktop`);
    if (!renamed) throw new Error('legacy macOS startup could not be disabled');
  } else {
    for (const item of legacyCommitCommands(takeover.platform)) {
      if (!(await runCommand(item)))
        throw new Error('legacy Windows startup could not be disabled');
    }
    for (const item of legacyRegistrationCleanupCommands(takeover.platform)) {
      if (!(await runCommand(item))) {
        log.warn('[camera] retired standalone helper registration could not be removed');
      }
    }
  }

  log.info('[camera] legacy standalone startup disabled; camera state and keychain preserved');
}

export async function finalizeLegacyHelperTakeover(
  takeover: LegacyTakeover,
  replacement: EmbeddedHelperReplacement,
  options: LegacyTakeoverOptions = {},
): Promise<LegacyTakeoverOutcome> {
  if (takeover.processPresenceAfterStop !== 'absent') return 'legacy_stop_required';
  if (takeover.startupPresence === 'absent') return 'embedded_active';

  try {
    await replacement.waitUntilHealthy(LEGACY_TAKEOVER_HEALTH_TIMEOUT_MS);
  } catch (error) {
    if (isHelperHealthTimeout(error)) {
      // Verified model downloads can legitimately outlive the migration health
      // deadline. Retire the legacy startup, but leave the embedded process
      // alive so provisioning and eager loadability checks can finish without
      // requiring an app restart.
      log.warn(
        '[camera] embedded runtime is still provisioning during legacy takeover; leaving it running',
      );
      try {
        await commitLegacyHelperTakeover(takeover, options);
        return 'embedded_degraded';
      } catch (cleanupError) {
        log.error(
          '[camera] embedded runtime is provisioning but legacy startup cleanup failed',
          cleanupError,
        );
        return 'legacy_cleanup_required';
      }
    }
    log.error('[camera] embedded runtime did not prove healthy during legacy takeover', error);
    try {
      await replacement.stop();
    } catch (stopError) {
      log.error('[camera] failed replacement could not be stopped before rollback', stopError);
    }
    try {
      await commitLegacyHelperTakeover(takeover, options);
    } catch (cleanupError) {
      log.error(
        '[camera] failed to retire legacy camera startup after replacement failure',
        cleanupError,
      );
    }
    // Never restart an older standalone Helper here. Pre-0.2 builds speak a
    // results contract the cloud now rejects (422), so reviving one only
    // produces a stream of discarded posts. A visible monitoring outage is
    // safer than silently reactivating a retired runtime.
    return 'no_runtime';
  }

  try {
    await commitLegacyHelperTakeover(takeover, options);
    return 'embedded_active';
  } catch (cleanupError) {
    // Keep the healthy embedded runtime running. The server-side minimum-version
    // gate prevents a surviving pre-0.2 token from receiving configuration, and
    // the next desktop relaunch retries this exact startup cleanup.
    log.error(
      '[camera] embedded runtime is healthy but legacy startup cleanup failed',
      cleanupError,
    );
    return 'legacy_cleanup_required';
  }
}
