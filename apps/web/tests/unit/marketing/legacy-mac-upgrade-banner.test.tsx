import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_MAC_REINSTALL_URL,
  LegacyMacUpgradeBanner,
} from '@/components/desktop/legacy-mac-upgrade-banner';
import type { ElectronAPI } from '@/lib/platform';

function desktopApi(platform: NodeJS.Platform, version: string): ElectronAPI {
  return {
    platform,
    getAppVersion: vi.fn(() => Promise.resolve(version)),
    getCameraStatus: vi.fn(),
    restartCameraHelper: vi.fn(),
    switchCameraWorkspace: vi.fn(),
    openCameraSetup: vi.fn(),
    onCameraUpdate: vi.fn(),
    openExternal: vi.fn(),
    getOpenAtLogin: vi.fn(),
    setOpenAtLogin: vi.fn(),
  };
}

afterEach(() => {
  delete (window as { electronAPI?: unknown }).electronAPI;
});

describe('legacy Mac desktop upgrade banner', () => {
  it('is mounted once by the root provider boundary shared by every route', () => {
    const providers = readFileSync(
      path.resolve(process.cwd(), 'components/shared/providers.tsx'),
      'utf8',
    );
    const rootLayout = readFileSync(path.resolve(process.cwd(), 'app/layout.tsx'), 'utf8');

    expect(providers).toContain(
      "import { LegacyMacUpgradeBanner } from '@/components/desktop/legacy-mac-upgrade-banner';",
    );
    expect(providers.match(/<LegacyMacUpgradeBanner\s*\/>/g)).toHaveLength(1);
    expect(rootLayout).toContain("import { Providers } from '@/components/shared/providers';");
    expect(rootLayout.match(/<Providers>/g)).toHaveLength(1);
  });

  it('gives the unsigned public Mac shell a one-time signed reinstall path', async () => {
    window.electronAPI = desktopApi('darwin', '1.0.0');

    render(<LegacyMacUpgradeBanner />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/one-time mac update required/i);
    expect(screen.getByText(/inventory and history stay in place/i)).toBeVisible();
    expect(screen.getByText(/pair this Mac and reconnect its cameras once/i)).toBeVisible();
    expect(screen.getByRole('link', { name: /open reinstall steps/i })).toHaveAttribute(
      'href',
      LEGACY_MAC_REINSTALL_URL,
    );
  });

  it('stays hidden for a current signed Mac app', async () => {
    window.electronAPI = desktopApi('darwin', '1.1.0');

    render(<LegacyMacUpgradeBanner />);
    await vi.waitFor(() => expect(window.electronAPI?.getAppVersion).toHaveBeenCalled());

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays hidden without probing the version on Windows', async () => {
    window.electronAPI = desktopApi('win32', '1.0.0');

    render(<LegacyMacUpgradeBanner />);
    await Promise.resolve();

    expect(window.electronAPI.getAppVersion).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
