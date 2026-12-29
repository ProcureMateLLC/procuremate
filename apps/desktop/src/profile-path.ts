import path from 'node:path';

// The public 1.0.0 artifacts used the scoped npm package name for Electron's
// profile. Pin that exact path so upgrades retain cookies, OAuth sessions, and
// other browser state even if package metadata changes later.
export const PACKAGED_PROFILE_DIRECTORY = path.join('@procuremate', 'desktop');
export const DEVELOPMENT_PROFILE_DIRECTORY = 'ProcureMate Development';

export function resolveDesktopUserDataPath(appDataPath: string, isPackaged: boolean): string {
  return path.join(
    appDataPath,
    isPackaged ? PACKAGED_PROFILE_DIRECTORY : DEVELOPMENT_PROFILE_DIRECTORY,
  );
}
