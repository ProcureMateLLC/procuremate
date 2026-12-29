import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEVELOPMENT_PROFILE_DIRECTORY,
  PACKAGED_PROFILE_DIRECTORY,
  resolveDesktopUserDataPath,
} from '../src/profile-path';

describe('desktop profile path', () => {
  it('keeps packaged upgrades on the exact public 1.0.0 profile', () => {
    const appData = path.join('Users', 'Alex', 'AppData', 'Roaming');

    expect(PACKAGED_PROFILE_DIRECTORY).toBe(path.join('@procuremate', 'desktop'));
    expect(resolveDesktopUserDataPath(appData, true)).toBe(
      path.join(appData, '@procuremate', 'desktop'),
    );
  });

  it('keeps development launches away from the packaged profile', () => {
    const appData = path.join('Users', 'Alex', 'AppData', 'Roaming');
    const development = resolveDesktopUserDataPath(appData, false);

    expect(development).toBe(path.join(appData, DEVELOPMENT_PROFILE_DIRECTORY));
    expect(development).not.toBe(resolveDesktopUserDataPath(appData, true));
  });
});
