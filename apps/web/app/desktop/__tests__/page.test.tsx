import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DesktopReleaseModule from '@/lib/desktop-release';
import { DESKTOP_RELEASES_PAGE } from '@/lib/desktop-release';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_PRIVACY_HEADING,
} from '@/lib/camera/camera-privacy-copy';
import DesktopPage from '../page';

const loadDesktopReleaseMock = vi.hoisted(() => vi.fn());
const verifiedDownloads = {
  windowsX64:
    'https://github.com/ProcureMateLLC/procuremate-releases/releases/download/desktop-v1.0.0/ProcureMate-win-x64.exe',
  macosArm64:
    'https://github.com/ProcureMateLLC/procuremate-releases/releases/download/desktop-v1.0.0/ProcureMate-mac-arm64.dmg',
  macosX64:
    'https://github.com/ProcureMateLLC/procuremate-releases/releases/download/desktop-v1.0.0/ProcureMate-mac-x64.dmg',
};

vi.mock('@/lib/desktop-release', async (importOriginal) => {
  const actual = await importOriginal<typeof DesktopReleaseModule>();
  return { ...actual, loadDesktopRelease: loadDesktopReleaseMock };
});

vi.mock('@/components/home-redesign/home-shell', () => ({
  HomeShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

describe('desktop marketing page', () => {
  beforeEach(() => {
    loadDesktopReleaseMock.mockResolvedValue({
      status: 'available',
      release: {
        tagName: 'desktop-v1.0.0',
        version: '1.0.0',
        downloads: verifiedDownloads,
      },
    });
  });

  it('offers account access in the header and mobile menu while keeping downloads on the page', async () => {
    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    const header = within(screen.getByRole('banner'));
    expect(header.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(header.getByRole('link', { name: 'Start free trial' })).toHaveAttribute(
      'href',
      '/signup',
    );
    expect(header.queryByRole('link', { name: /download app/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /download for windows/i })).toBeVisible();

    const toggle = header.getByRole('button', { name: 'Open menu' });
    fireEvent.click(toggle);
    const menu = document.getElementById('nav-mobile-menu')!;
    expect(menu).not.toHaveAttribute('hidden');
    expect(within(menu).getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(within(menu).getByRole('link', { name: 'Start free trial' })).toHaveAttribute(
      'href',
      '/signup',
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(menu).toHaveAttribute('hidden');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('offers every verified desktop target and explains the embedded runtime', async () => {
    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    expect(
      screen.getByRole('heading', { name: /the whole supply room\.\s*one app\./i }),
    ).toBeVisible();
    expect(screen.getByText(/no separate helper to install/i)).toBeVisible();
    expect(screen.getByRole('link', { name: /download for windows/i })).toHaveAttribute(
      'href',
      verifiedDownloads.windowsX64,
    );
    expect(screen.getByRole('link', { name: /apple silicon/i })).toHaveAttribute(
      'href',
      verifiedDownloads.macosArm64,
    );
    expect(screen.getByRole('link', { name: /intel mac/i })).toHaveAttribute(
      'href',
      verifiedDownloads.macosX64,
    );
    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === 'P' &&
          element.textContent?.includes(CAMERA_PRIVACY_HEADING) === true &&
          element.textContent.includes(CAMERA_CLIP_ANALYSIS_DETAIL),
      ),
    ).toBeVisible();
    expect(screen.queryByText(/cloud AI to identify/i)).toBeNull();
    expect(screen.queryByText(/cannot upload camera images/i)).not.toBeInTheDocument();
    expect(screen.getByText(/shelf-change result travel over authenticated HTTPS/i)).toBeVisible();
    expect(screen.getByText(/manual shelf-photo scans are separate/i)).toBeVisible();
    expect(screen.queryByText(/webcam/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/masked before-and-after crops/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/hosted Roboflow Workflow B/i)).not.toBeInTheDocument();
    expect(screen.getByText(/auto-apply is off by default/i)).toBeVisible();
    expect(screen.getByRole('link', { name: /read the privacy policy/i })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });

  it('gives unsigned Mac 1.0.0 users explicit one-time replacement instructions', async () => {
    render(
      await DesktopPage({
        searchParams: Promise.resolve({ 'legacy-mac': '1' }),
      }),
    );

    expect(
      screen.getByRole('heading', { name: /updating procuremate 1\.0\.0 on a mac/i }),
    ).toBeVisible();
    expect(screen.getByText(/original public mac app was unsigned/i)).toBeVisible();
    expect(document.getElementById('mac-v1-reinstall')).toBeVisible();
    expect(screen.getByText(/one-time manual reinstall/i)).toBeVisible();
    expect(screen.getByText(/drag ProcureMate into Applications/i).closest('li')).toHaveTextContent(
      /choose Replace/i,
    );
    expect(screen.getByText(/pair this Mac and reconnect each camera/i)).toBeVisible();
    expect(screen.getByText(/inventory and camera history.*stay intact/i)).toBeVisible();
    expect(screen.getByText(/local camera connections cannot be assumed to carry/i)).toBeVisible();
    expect(screen.getByText(/future signed releases update automatically/i)).toBeVisible();
    expect(loadDesktopReleaseMock).toHaveBeenCalledWith({ fresh: true });
  });

  it('explains choosing a Mac installer and installing into Applications', async () => {
    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Installing on a Mac')).toBeVisible();
    expect(screen.getByText(/About This Mac/)).toHaveTextContent(
      /Chip.*Apple silicon.*Processor.*Intel Mac/,
    );
    expect(screen.getByText(/downloaded DMG/)).toHaveTextContent(/Applications/);
    expect(screen.getByRole('link', { name: /open procuremate/i })).toHaveAttribute(
      'href',
      'procuremate://open?path=/dashboard',
    );
    for (const name of [/download for windows/i, /apple silicon/i, /intel mac/i]) {
      expect(screen.getByRole('link', { name })).not.toHaveAttribute('target', '_blank');
    }
  });

  it.each(['available', 'unpublished', 'unavailable'])(
    'makes the old Mac reinstall guide discoverable when releases are %s',
    async (status) => {
      if (status !== 'available') {
        loadDesktopReleaseMock.mockResolvedValue({ status, reason: 'network' });
      }
      render(await DesktopPage({ searchParams: Promise.resolve({}) }));

      expect(
        screen.getByRole('link', { name: /upgrading from mac version 1\.0\.0/i }),
      ).toHaveAttribute('href', '/desktop?legacy-mac=1#mac-v1-reinstall');
    },
  );

  it('does not strand legacy Mac users while the signed release is being published', async () => {
    loadDesktopReleaseMock.mockResolvedValue({ status: 'unpublished' });

    render(
      await DesktopPage({
        searchParams: Promise.resolve({ 'legacy-mac': '1' }),
      }),
    );

    expect(screen.getByText(/signed Mac replacement is being published/i)).toBeVisible();
    expect(
      screen.getByText(/keep ProcureMate closed and refresh this page shortly/i),
    ).toBeVisible();
    expect(screen.getByText(/do not reinstall version 1\.0\.0/i)).toBeVisible();
    expect(screen.getByText(/once the signed installer buttons appear/i)).toBeVisible();
    expect(screen.getByText(/refresh for signed Mac installer/i)).toBeVisible();
    expect(screen.queryByRole('link', { name: /view verified releases/i })).not.toBeInTheDocument();
  });

  it('shows a useful pilot-access action instead of dead download links before release', async () => {
    loadDesktopReleaseMock.mockResolvedValue({ status: 'unpublished' });

    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/desktop installers are not publicly available yet/i)).toBeVisible();
    expect(screen.getAllByRole('link', { name: /request desktop access/i })).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /download for windows/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /apple silicon/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/final release verification/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/builds? ready/i)).not.toBeInTheDocument();
  });

  it('shows a truthful temporary-unavailability state when release verification times out', async () => {
    loadDesktopReleaseMock.mockResolvedValue({ status: 'unavailable', reason: 'timeout' });

    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/desktop downloads are temporarily unavailable/i)).toBeVisible();
    expect(screen.getByText(/could not check the latest installer/i)).toBeVisible();
    expect(screen.getByRole('link', { name: /^view verified desktop releases$/i })).toHaveAttribute(
      'href',
      DESKTOP_RELEASES_PAGE,
    );
    expect(screen.queryByRole('link', { name: /download for windows/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /apple silicon/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/final release verification/i)).not.toBeInTheDocument();
  });

  it('keeps installer bytes gated when GitHub returns 403', async () => {
    loadDesktopReleaseMock.mockResolvedValue({ status: 'unavailable', reason: 'forbidden' });

    render(await DesktopPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/desktop downloads are temporarily unavailable/i)).toBeVisible();
    expect(screen.getByRole('link', { name: /^view verified desktop releases$/i })).toHaveAttribute(
      'href',
      DESKTOP_RELEASES_PAGE,
    );
    expect(screen.queryByRole('link', { name: /download for windows/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /apple silicon/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/signed \.exe/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/signed \+ notarized \.dmg/i)).not.toBeInTheDocument();
  });
});
