import { fireEvent, render as renderBare, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { HelperStatusCard } from '@/app/(app)/camera/_components/helper-status-card';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

function render(ui: ReactElement) {
  return renderBare(<ConfirmDialogProvider>{ui}</ConfirmDialogProvider>);
}

function helper(overrides: Partial<CameraHubModel['helper']> = {}): CameraHubModel['helper'] {
  return {
    state: 'online',
    agentId: 'agent-1',
    version: '0.1.11',
    lastHeartbeatAt: new Date().toISOString(),
    nextAction: null,
    ...overrides,
  };
}

function renderCard(
  helperState = helper(),
  counts: { configured: number; watching: number } = { configured: 0, watching: 0 },
  canManage = true,
) {
  // The roster the page derives from the same model: one explicit row for the
  // single live helper, none once it is revoked or was never installed.
  const helpers: CameraHubModel['helpers'] =
    helperState.agentId && helperState.state !== 'not_installed' && helperState.state !== 'revoked'
      ? [
          {
            agentId: helperState.agentId,
            version: helperState.version,
            lastHeartbeatAt: helperState.lastHeartbeatAt,
            state: helperState.state,
            ownedCameraCount: counts.configured,
          },
        ]
      : [];
  return render(
    <HelperStatusCard
      helper={helperState}
      helpers={helpers}
      multipleHelpersOnline={false}
      canManage={canManage}
      configuredCameraCount={counts.configured}
      watchingCameraCount={counts.watching}
    />,
  );
}

describe('<HelperStatusCard>', () => {
  it('makes the installed version visible without a redundant download action', () => {
    renderCard();

    expect(screen.getByText('Camera runtime is online — no cameras connected')).toBeInTheDocument();
    expect(screen.getByText('v0.1.11')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /legacy helper/i })).not.toBeInTheDocument();
    expect(screen.getByText(/runtime is ready.*select its shelf area/i)).toBeVisible();
    expect(screen.getByText('Runtime version')).toBeVisible();
    expect(screen.getByText('Online')).toBeVisible();
    expect(screen.queryByText('Connected')).not.toBeInTheDocument();
  });

  it('reports real watching counts without turning helper status into camera status', () => {
    renderCard(helper(), { configured: 2, watching: 1 });

    expect(screen.getByText('Camera runtime is online')).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 cameras is actively watching/i)).toBeVisible();
    expect(screen.getByText('Online')).toBeVisible();
  });

  it('does not claim configured cameras are connected when none are watching', () => {
    renderCard(helper(), { configured: 3, watching: 0 });

    expect(screen.getByText('Camera runtime is online')).toBeInTheDocument();
    expect(
      screen.getByText(/3 cameras are configured, but none are actively watching/i),
    ).toBeVisible();
    expect(screen.queryByText(/3 of 3 cameras/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Connected')).not.toBeInTheDocument();
  });

  it('opens an old runtime for its in-app update and labels the legacy fallback', () => {
    renderCard(
      helper({
        state: 'update_required',
        version: '0.1.5',
        nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
      }),
    );

    expect(screen.getByText('Update the camera runtime')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Update ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(screen.queryByRole('link', { name: /open camera runtime/i })).toBeNull();
    expect(document.querySelector('a[href^="http://127.0.0.1"]')).toBeNull();
    expect(screen.queryByRole('link', { name: /legacy helper migration update/i })).toBeNull();
  });

  it('names the tray or menu update inside Desktop instead of linking to the download page', () => {
    window.procuremateDesktopSetup = true;
    try {
      renderCard(
        helper({
          state: 'update_required',
          version: '0.1.5',
          nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
        }),
      );
      expect(screen.queryByRole('link', { name: 'Update ProcureMate Desktop' })).toBeNull();
      expect(screen.getByText(/Check for updates/)).toBeInTheDocument();
    } finally {
      delete window.procuremateDesktopSetup;
    }
  });

  it('updates an old revoked helper before offering pairing', () => {
    renderCard(
      helper({
        state: 'revoked',
        version: '0.1.11',
        nextAction: {
          kind: 'link',
          label: 'Update ProcureMate Desktop first',
          href: '/desktop',
        },
      }),
    );

    expect(screen.getByText('Update before reconnecting')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Update ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(screen.queryByRole('link', { name: /legacy helper migration update/i })).toBeNull();
    expect(
      screen.queryByRole('link', { name: /reconnect camera runtime/i }),
    ).not.toBeInTheDocument();
  });

  it('warns about two runtimes online with a count, one row per machine', () => {
    const helpers: CameraHubModel['helpers'] = [
      {
        agentId: 'agent-1',
        version: '0.2.0',
        lastHeartbeatAt: new Date().toISOString(),
        state: 'online',
        ownedCameraCount: 1,
      },
      {
        agentId: 'agent-2',
        version: '0.1.30',
        lastHeartbeatAt: new Date().toISOString(),
        state: 'online',
        ownedCameraCount: 0,
      },
    ];
    render(
      <HelperStatusCard
        helper={helper()}
        helpers={helpers}
        multipleHelpersOnline
        canManage
        configuredCameraCount={1}
        watchingCameraCount={1}
      />,
    );

    expect(screen.getByText('2 online')).toBeVisible();
    expect(screen.getByText('2 camera runtimes are online')).toBeInTheDocument();
    expect(screen.getByText(/choose View camera only in Camera setup/)).toBeVisible();
    expect(screen.queryByText(/1 of 1 camera is actively watching/)).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Paired camera runtimes' })).toBeInTheDocument();
    expect(screen.getByText('Camera runtime v0.2.0')).toBeInTheDocument();
    expect(screen.getByText('Camera runtime v0.1.30')).toBeInTheDocument();
  });

  it('reports the result when an offline helper is checked again', async () => {
    renderCard(
      helper({
        state: 'offline',
        lastHeartbeatAt: '2026-01-01T00:00:00Z',
        nextAction: { kind: 'recheck', label: 'Check again' },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /check again/i }));
    expect(await screen.findByText(/still not reporting/i)).toBeInTheDocument();
  });

  it('shows status but no management actions to staff', () => {
    renderCard(helper(), { configured: 0, watching: 0 }, false);

    expect(screen.getByText(/camera runtime is online/i)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
