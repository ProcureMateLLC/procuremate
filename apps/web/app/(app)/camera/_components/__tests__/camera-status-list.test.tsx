import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import { CameraStatusList } from '../camera-status-list';

const refresh = vi.fn();
const success = vi.fn();
const error = vi.fn();
const fetchMock = vi.fn();
const { invalidateQueries, setQueriesData } = vi.hoisted(() => ({
  invalidateQueries: vi.fn(() => Promise.resolve()),
  setQueriesData: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries, setQueriesData }),
}));
vi.mock('@/components/ui/toast', () => ({ useToast: () => ({ success, error }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('../camera-actions-menu', () => ({ CameraActionsMenu: () => null }));
vi.mock('../helper-recheck-button', () => ({
  HelperRecheckButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));

beforeEach(() => {
  refresh.mockReset();
  success.mockReset();
  error.mockReset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true });
  globalThis.fetch = fetchMock as never;
});

describe('CameraStatusList', () => {
  it('re-reads live activity at once after resuming, so tiles stop saying Paused', async () => {
    invalidateQueries.mockClear();
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Pantry',
      identity: null,
      connectionType: 'rtsp',
      state: 'paused',
      pill: { label: 'Paused', tone: 'is-warn', showsLastEvent: false },
      room: { id: '22222222-2222-4222-8222-222222222222', name: 'Pantry' },
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'resume', label: 'Resume monitoring', cameraId: 'x' },
      rediscoverable: false,
      dismissible: false,
    } as CameraHubModel['cameras'][number];
    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Monitoring resumed'));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/cameras/${camera.id}`,
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'active' }) }),
    );
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['camera-live-activity'] });
    expect(refresh).toHaveBeenCalled();
    // The resume is recorded in the cached feed first, for this camera only, so a
    // failed re-read cannot leave its tile on Paused.
    const [filter, update] = setQueriesData.mock.calls.at(-1) as unknown as [
      unknown,
      (data: unknown) => { cameras: { cameraId: string; state: string }[] },
    ];
    expect(filter).toEqual({ queryKey: ['camera-live-activity'] });
    const updated = update({
      organizationId: 'org-1',
      observedAt: '2026-10-22T12:00:00.000Z',
      cameras: [
        { cameraId: camera.id, state: 'paused', events: [] },
        { cameraId: 'other', state: 'paused', events: [] },
      ],
    });
    expect(updated.cameras.map((entry) => entry.state)).toEqual(['not_processing', 'paused']);
  });

  it('leaves the add-camera action to the page header', () => {
    render(
      <CameraStatusList cameras={[]} assignableRooms={[]} canManage helperLastHeartbeatAt={null} />,
    );

    expect(screen.queryByRole('link', { name: /add camera/i })).not.toBeInTheDocument();
  });

  it('does not repeat runtime-level recovery on every camera row', () => {
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Pantry camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'error',
      pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
      room: { id: '22222222-2222-4222-8222-222222222222', name: 'Pantry' },
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'link', label: 'Reconnect camera runtime', href: '/camera/connect' },
      rediscoverable: true,
      dismissible: false,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        centralHelperAction={{
          kind: 'link',
          label: 'Reconnect camera runtime',
          href: '/camera/connect',
        }}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(
      screen.queryByRole('link', { name: /reconnect camera runtime/i }),
    ).not.toBeInTheDocument();
  });

  it('does not repeat the central "Check again" on every offline camera row', () => {
    // An offline helper with four cameras used to render five identical
    // "Check again" buttons — the Helper card's plus one per row.
    const camera = (id: string, label: string) =>
      ({
        id,
        label,
        identity: null,
        connectionType: 'rtsp',
        state: 'error',
        pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
        room: null,
        lastSeenAt: null,
        latestInferenceAt: null,
        pendingReviewCount: 0,
        unrecognizedCount: 0,
        lastError: null,
        nextAction: { kind: 'recheck', label: 'Check again' },
        rediscoverable: true,
        dismissible: false,
      }) as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera('c1', 'Pantry camera'), camera('c2', 'Dock camera')]}
        assignableRooms={[]}
        canManage
        centralHelperAction={{ kind: 'recheck', label: 'Check again' }}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.queryByRole('button', { name: /check again/i })).not.toBeInTheDocument();
  });

  it('keeps a row "Check again" when the central card offers no recovery', () => {
    const camera = {
      id: 'c1',
      label: 'Pantry camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'error',
      pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
      room: null,
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'recheck', label: 'Check again' },
      rediscoverable: true,
      dismissible: false,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        centralHelperAction={null}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByRole('button', { name: /check again/i })).toBeInTheDocument();
  });

  it('explains a watching camera in the calm meta style and a fault in the error style', () => {
    const base = {
      identity: null,
      connectionType: 'rtsp',
      room: null,
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      nextAction: null,
      rediscoverable: true,
      dismissible: false,
    };
    const cameras = [
      {
        ...base,
        id: 'credit',
        label: 'Pantry camera',
        state: 'monitoring',
        condition: 'ai_credit',
        pill: { label: 'Can’t name products · AI credit used up', tone: 'is-warn' },
        lastError: 'This workspace’s AI credit is used up.',
      },
      {
        ...base,
        id: 'reading',
        label: 'Stock camera',
        state: 'error',
        condition: 'not_reading',
        pill: { label: 'Video only · not reading', tone: 'is-warn' },
        lastError: 'Cloud recognition is unavailable.',
      },
    ] as CameraHubModel['cameras'];

    render(
      <CameraStatusList
        cameras={cameras}
        assignableRooms={[]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByText('This workspace’s AI credit is used up.')).toHaveClass('cam-row-meta');
    expect(screen.getByText('Cloud recognition is unavailable.')).toHaveClass('cam-row-error');
  });

  it.each([true, false])(
    'shows a placement warning in warn, with Edit watched area only when setup is on (%s)',
    (helperSetupEnabled) => {
      const camera = {
        id: 'placement',
        label: 'Pantry camera',
        identity: null,
        connectionType: 'rtsp',
        state: 'monitoring',
        condition: 'camera_position',
        placement: 'view_moved',
        pill: { label: 'Check camera position', tone: 'is-warn', showsLastEvent: false },
        room: null,
        lastSeenAt: null,
        latestInferenceAt: null,
        pendingReviewCount: 0,
        unrecognizedCount: 0,
        lastError: 'The camera’s view has moved since its shelf area was drawn.',
        nextAction: { kind: 'link', label: 'Edit watched area', href: '/camera/connect' },
        rediscoverable: true,
        dismissible: false,
      } as CameraHubModel['cameras'][number];

      render(
        <CameraStatusList
          cameras={[camera]}
          assignableRooms={[]}
          canManage
          helperSetupEnabled={helperSetupEnabled}
          helperLastHeartbeatAt={null}
        />,
      );

      expect(
        screen.getByText('The camera’s view has moved since its shelf area was drawn.'),
      ).toHaveClass('cam-row-error', 'is-warn');
      const link = screen.queryByRole('link', { name: 'Edit watched area' });
      if (helperSetupEnabled) expect(link).toHaveAttribute('href', '/camera/connect');
      else expect(link).toBeNull();
    },
  );

  it('keeps an outdated camera recovery action when the Helper card is gated off', () => {
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Pantry camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'error',
      pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
      room: { id: '22222222-2222-4222-8222-222222222222', name: 'Pantry' },
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
      rediscoverable: true,
      dismissible: false,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        helperSetupEnabled={false}
        centralHelperAction={null}
        helperLastHeartbeatAt={null}
      />,
    );

    // WS3-D6 (a): a gated session gets the steps, never a loopback link.
    expect(
      screen.getByText(
        /On the facility computer: In ProcureMate Desktop, choose Check for updates/,
      ),
    ).toHaveClass('cam-row-meta');
    expect(document.querySelector('a[href^="http://127.0.0.1"]')).toBeNull();
  });

  it('keeps a camera-owned Helper recovery action when the site Helper is healthy', () => {
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Pantry camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'error',
      pill: { label: 'Not responding', tone: 'is-warn', showsLastEvent: false },
      room: { id: '22222222-2222-4222-8222-222222222222', name: 'Pantry' },
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: '/desktop' },
      rediscoverable: true,
      dismissible: false,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        centralHelperAction={null}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByRole('link', { name: 'Update ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
  });

  it('dismisses a discovered camera from the attention list without deleting it', async () => {
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Unused entrance camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'needs_setup',
      pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
      room: null,
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'link', label: 'Finish setup', href: '/camera/connect' },
      rediscoverable: true,
      dismissible: true,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[camera]}
        assignableRooms={[]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`/api/cameras/${camera.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setup_dismissed: true }),
      }),
    );
    expect(success).toHaveBeenCalledWith('Camera dismissed');
    expect(refresh).toHaveBeenCalled();
  });

  it('shows dismissed cameras in a collapsed recovery list and restores one', async () => {
    const camera = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Unused entrance camera',
      identity: null,
      connectionType: 'rtsp',
      state: 'needs_setup',
      pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
      room: null,
      lastSeenAt: null,
      latestInferenceAt: null,
      pendingReviewCount: 0,
      unrecognizedCount: 0,
      lastError: null,
      nextAction: { kind: 'link', label: 'Finish setup', href: '/camera/connect' },
      rediscoverable: true,
      dismissible: false,
    } as CameraHubModel['cameras'][number];

    render(
      <CameraStatusList
        cameras={[]}
        dismissedCameras={[camera]}
        assignableRooms={[]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.queryByRole('heading', { name: camera.label })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Removed and dismissed cameras (1)'));
    fireEvent.click(screen.getByRole('button', { name: `Restore ${camera.label}` }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`/api/cameras/${camera.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setup_dismissed: false }),
      }),
    );
    expect(success).toHaveBeenCalledWith('Camera restored');
    expect(refresh).toHaveBeenCalled();
  });
});
