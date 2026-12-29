import fs from 'node:fs';
import path from 'node:path';
import type { shell } from 'electron';

type ShortcutShell = Pick<typeof shell, 'readShortcutLink' | 'writeShortcutLink'>;

// Windows keeps pinned shortcuts across upgrades, including their old identity.
// Updating the installer-created Start menu shortcut does not update this copy.
export function repairWindowsTaskbarShortcuts(
  appData: string,
  executable: string,
  appId: string,
  shortcuts: ShortcutShell,
): { updated: number; failed: number } {
  const directory = path.join(
    appData,
    'Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar',
  );
  const result = { updated: 0, failed: 0 };
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.failed++;
    return result;
  }

  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith('.lnk')) continue;
    const shortcutPath = path.join(directory, entry);
    try {
      const shortcut = shortcuts.readShortcutLink(shortcutPath);
      if (
        shortcut.appUserModelId !== 'electron.app.ProcureMate' ||
        path.win32.normalize(shortcut.target).toLowerCase() !==
          path.win32.normalize(executable).toLowerCase()
      ) {
        continue;
      }
      // Update only branding; preserve arguments, working directory, and pin order.
      if (
        shortcuts.writeShortcutLink(shortcutPath, 'update', {
          target: shortcut.target,
          appUserModelId: appId,
          icon: executable,
          iconIndex: 0,
        })
      ) {
        result.updated++;
      } else {
        result.failed++;
      }
    } catch {
      // A damaged or inaccessible pin must never prevent the app from opening.
      result.failed++;
    }
  }
  return result;
}
