import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { ToastProvider } from '@/components/ui/toast';
import { buildCameraHub } from '@/lib/cameras/camera-hub';
import type { CameraHelperStatus, ElectronAPI } from '@/lib/platform';
import { CameraMonitoringHub } from '../camera-monitoring-hub';

const cameraSearch = vi.hoisted(() => ({ value: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(cameraSearch.value),
}));

const now = new Date('2026-09-24T19:23:00Z');
const hubInput: Parameters<typeof buildCameraHub>[0] = {
  now,
  minimumAgentVersion: '0.2.0',
  hostedInferenceEnabled: true,
  agents: [{ id: 'a', status: 'paired', version: '0.2.0', lastHeartbeatAt: now.toISOString() }],
  cameras: [
    {
      id: 'c',
      roomId: 'r',
      status: 'active',
      connectionType: 'rtsp',
      agentRef: 'a',
      lastSeenAt: now.toISOString(),
    },
  ],
  rooms: [{ id: 'r', name: 'Pantry' }],
  latestInferences: [],
  pendingReviewCounts: {},
};
const hub = buildCameraHub(hubInput);

const interrupted: CameraHelperStatus = {
  phase: 'running',
  version: '0.2.0',
  paired: true,
  discoveredCameraCount: 1,
  configuredCameraCount: 1,
  monitoringFault: null,
  cloudError: null,
  storageWarning: null,
  authenticationRequired: null,
  relinkReason: null,
  pairingCodeExpired: false,
  droppedResultsTotal: 0,
  droppedResultsSinceReport: 0,
  runtimeWarning: null,
  restartCount: 0,
  updatedAt: now.toISOString(),
  diagnostics: {
    cameras: [
      {
        cameraId: 'c',
        state: 'stalled',
        frameAgeSeconds: null,
        decodedFrames: 100,
        captureFailures: 1,
      },
    ],
    frames: null,
    events: null,
    resultCount: 0,
    lastResultSeconds: null,
    p95ResultSeconds: null,
    maxResultSeconds: null,
    warning: 'stalled',
  },
};

function showHub(overrides: Partial<ComponentProps<typeof CameraMonitoringHub>> = {}) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <ConfirmDialogProvider>
          <CameraMonitoringHub
            organizationId="org-1"
            hub={hub}
            canManage
            helperSetupEnabled={false}
            monitoringBlocked={false}
            {...overrides}
          />
        </ConfirmDialogProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cameraSearch.value = '';
  delete window.electronAPI;
  vi.restoreAllMocks();
});

describe('CameraMonitoringHub', () => {
  it('shows settings as a camera selector beside one live view and direct editing', () => {
    const camera = hubInput.cameras[0]!;
    const multiple = buildCameraHub({
      ...hubInput,
      cameras: [camera, { ...camera, id: 'second', roomId: 'office', status: 'paused' }],
      rooms: [...hubInput.rooms, { id: 'office', name: 'Office' }],
    });
    showHub({ presentation: 'settings', hub: multiple, helperSetupEnabled: true });
    const workspace = screen.getByRole('region', { name: 'Camera workspace' });
    const chooser = within(workspace).getByRole('navigation', { name: 'Choose a camera' });
    expect(within(chooser).getAllByRole('link')).toHaveLength(2);
    const current = within(chooser)
      .getAllByRole('link')
      .find((link) => link.getAttribute('aria-current') === 'true')!;
    const id = new URL(current.getAttribute('href')!, 'https://example.test').searchParams.get(
      'camera',
    );
    expect(within(workspace).getByRole('link', { name: 'Edit watched area' })).toHaveAttribute(
      'href',
      `/camera/connect?edit_camera=${id}`,
    );
    expect(within(workspace).getAllByRole('region', { name: /live view$/ })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Camera views' })).not.toBeInTheDocument();
  });

  it('selects the camera in the URL and recovers when that camera was removed', () => {
    cameraSearch.value = 'camera=c';
    const { unmount } = showHub({ presentation: 'settings' });
    expect(screen.getByRole('region', { name: 'Pantry live view' })).toBeVisible();
    unmount();
    cameraSearch.value = 'camera=removed';
    showHub({ presentation: 'settings' });
    expect(screen.getByRole('region', { name: 'Pantry live view' })).toBeVisible();
  });

  it('keeps technical panels behind Troubleshooting and calls a paused camera paused', () => {
    const camera = hubInput.cameras[0]!;
    showHub({
      presentation: 'settings',
      helperSetupEnabled: true,
      hub: buildCameraHub({
        ...hubInput,
        cameras: [camera, { ...camera, id: 'second', roomId: 'office', status: 'paused' }],
        rooms: [...hubInput.rooms, { id: 'office', name: 'Office' }],
      }),
    });
    expect(screen.getByText('1 camera watching')).toBeVisible();
    expect(screen.getByText('1 paused')).toBeVisible();
    const summary = screen.getByText('Troubleshooting');
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(
      screen.getByRole('region', { name: 'Monitoring status', hidden: true }),
    ).not.toBeVisible();
    fireEvent.click(summary);
    expect(details).toHaveAttribute('open');
  });

  it('keeps settings read-only for staff', () => {
    showHub({ presentation: 'settings', canManage: false });
    expect(screen.getByRole('navigation', { name: 'Choose a camera' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Edit watched area' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Manage/ })).not.toBeInTheDocument();
  });

  it('shows every configured room camera as an expandable thumbnail before monitoring controls', () => {
    const camera = hubInput.cameras[0]!;
    const multiple = buildCameraHub({
      ...hubInput,
      cameras: [
        { ...camera, id: 'c1', createdAt: '2026-09-01T00:00:00Z' },
        { ...camera, id: 'c2', createdAt: '2026-09-02T00:00:00Z' },
        { ...camera, id: 'c3', roomId: 'office', status: 'paused' },
        { ...camera, id: 'unassigned', roomId: null, status: 'pending' },
      ],
      rooms: [...hubInput.rooms, { id: 'office', name: 'Office' }],
    });
    showHub({ hub: multiple });

    const gallery = screen.getByRole('region', { name: 'Camera views' });
    expect(
      within(gallery)
        .getAllByRole('heading', { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(['Office', 'Pantry 1', 'Pantry 2']);
    for (const label of ['Pantry 1', 'Pantry 2', 'Office']) {
      expect(within(gallery).getByRole('region', { name: `${label} live view` })).toHaveClass(
        'is-thumbnail',
      );
    }
    expect(
      within(gallery)
        .getAllByRole('link', { name: 'View room' })
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/locations/office', '/locations/r', '/locations/r']);
    const monitoring = screen.getByRole('region', { name: 'Monitoring status' });
    expect(gallery.compareDocumentPosition(monitoring) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByRole('button', { name: 'Manage Pantry 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Manage Office' })).toBeVisible();
    expect(
      within(screen.getByRole('region', { name: 'Your cameras' })).getByText('Paused'),
    ).toBeVisible();
  });

  it.each([true, false])('keeps an actionable empty state (manager: %s)', (canManage) => {
    showHub({ hub: buildCameraHub({ ...hubInput, cameras: [] }), canManage });

    expect(screen.queryByRole('region', { name: 'Camera views' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'No cameras are connected yet.' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'No cameras connected' })).toBeVisible();
    expect(
      screen.getByText(
        canManage
          ? 'Choose Add camera to ask ProcureMate to switch camera setup on for you.'
          : 'Ask an owner or manager to add a camera.',
      ),
    ).toBeVisible();
  });

  it('keeps the camera list and plan pause while withholding live viewers', () => {
    showHub({ monitoringBlocked: true });

    expect(screen.queryByRole('region', { name: 'Camera views' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Your cameras' })).toBeVisible();
    expect(screen.getByText('Monitoring paused by plan')).toBeVisible();
  });

  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ])(
    'keeps one review queue action when no active cameras remain (manager: %s, plan blocked: %s)',
    (canManage, monitoringBlocked) => {
      showHub({
        hub: { ...buildCameraHub({ ...hubInput, cameras: [] }), totalPendingReviews: 2 },
        canManage,
        monitoringBlocked,
      });

      expect(screen.getAllByRole('link', { name: 'Review 2' })).toHaveLength(1);
      expect(screen.getByRole('link', { name: 'Review 2' })).toHaveAttribute(
        'href',
        '/inventory/review',
      );
    },
  );

  it.each([true, false])(
    'keeps a single camera review action for each role (manager: %s)',
    (canManage) => {
      showHub({ hub: buildCameraHub({ ...hubInput, pendingReviewCounts: { c: 2 } }), canManage });

      expect(screen.getAllByRole('link', { name: 'Review 2' })).toHaveLength(1);
      expect(screen.getByRole('link', { name: 'Review 2' })).toHaveAttribute(
        'href',
        '/inventory/review',
      );
    },
  );

  it('shows staff the same camera and room without management controls', () => {
    showHub({ canManage: false });

    const gallery = screen.getByRole('region', { name: 'Camera views' });
    expect(within(gallery).getByRole('heading', { name: 'Pantry' })).toBeVisible();
    expect(within(gallery).getByRole('link', { name: 'View room' })).toHaveAttribute(
      'href',
      '/locations/r',
    );
    expect(screen.queryByRole('button', { name: /Manage/ })).toBeNull();
  });

  it('uses one Desktop status subscription for the runtime warning, coverage and row, then recovers', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    const unsubscribe = vi.fn();
    const api: ElectronAPI = {
      platform: 'darwin',
      getAppVersion: vi.fn().mockResolvedValue('1.1.15'),
      getCameraStatus: vi.fn().mockResolvedValue(interrupted),
      onCameraUpdate: vi.fn().mockReturnValue(unsubscribe),
      getCameraLiveFrame: vi.fn().mockResolvedValue({ cameraId: 'c', state: 'unavailable' }),
      restartCameraHelper: vi.fn().mockResolvedValue(interrupted),
      switchCameraWorkspace: vi.fn().mockResolvedValue(interrupted),
      openCameraSetup: vi.fn().mockResolvedValue(undefined),
      openExternal: vi.fn().mockResolvedValue(undefined),
      getOpenAtLogin: vi.fn().mockResolvedValue(true),
      setOpenAtLogin: vi.fn().mockResolvedValue(true),
    };
    window.electronAPI = api;
    const view = showHub();
    expect(
      await screen.findByRole('heading', { name: 'Nothing is being watched right now.' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Check camera monitoring' })).toBeVisible();
    const row = within(screen.getByRole('region', { name: 'Your cameras' }))
      .getByRole('heading', { name: 'Pantry' })
      .closest('article')!;
    expect(within(row).getByText('Video interrupted')).toBeVisible();
    expect(within(row).queryByText(/Watching/)).not.toBeInTheDocument();
    expect(api.onCameraUpdate).toHaveBeenCalledOnce();
    expect(api.getCameraStatus).toHaveBeenCalledOnce();
    const listener = vi.mocked(api.onCameraUpdate).mock.calls[0]![0];
    act(() =>
      listener({
        ...interrupted,
        diagnostics: {
          ...interrupted.diagnostics!,
          warning: null,
          cameras: [
            {
              cameraId: 'c',
              state: 'live',
              frameAgeSeconds: 0.1,
              decodedFrames: 101,
              captureFailures: 1,
            },
          ],
        },
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Your camera is watching.' })).toBeVisible();
    expect(within(row).getByText('Watching · no events yet')).toBeVisible();
    expect(screen.queryByText('Video interrupted')).not.toBeInTheDocument();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('names the workspace on the Desktop card and marks this computer on the roster (WS7-T10)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    // Two runtimes, so the card lists a roster; this computer runs the second one.
    const twoRuntimes = buildCameraHub({
      ...hubInput,
      agents: [
        ...hubInput.agents,
        { id: 'b', status: 'paired', version: '0.2.0', lastHeartbeatAt: now.toISOString() },
      ],
    });
    const linked: CameraHelperStatus = { ...interrupted, diagnostics: null, agentId: 'B' };
    window.electronAPI = {
      platform: 'win32',
      getAppVersion: vi.fn().mockResolvedValue('1.1.62'),
      getCameraStatus: vi.fn().mockResolvedValue(linked),
      onCameraUpdate: vi.fn().mockReturnValue(() => undefined),
      restartCameraHelper: vi.fn().mockResolvedValue(linked),
      switchCameraWorkspace: vi.fn().mockResolvedValue(linked),
      openCameraSetup: vi.fn().mockResolvedValue(undefined),
      openExternal: vi.fn().mockResolvedValue(undefined),
      getOpenAtLogin: vi.fn().mockResolvedValue(true),
      setOpenAtLogin: vi.fn().mockResolvedValue(true),
    };
    showHub({ hub: twoRuntimes, organizationName: 'Acme', helperSetupEnabled: true });

    expect(await screen.findByText(/Linked to Acme\./)).toBeVisible();
    const rows = within(screen.getByRole('list', { name: /paired camera runtimes/i })).getAllByRole(
      'listitem',
    );
    expect(rows.filter((row) => within(row).queryByText('This computer'))).toHaveLength(1);
  });

  it.each([
    [true, 'Open settings'],
    [false, 'View status'],
  ])('lists each camera to reposition on Home (manager %s)', (canManage, linkName) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    const placed = buildCameraHub({
      ...hubInput,
      placementSummaries: [
        {
          cameraId: 'c',
          monitoredSeconds: 3_600,
          windowsInsidePalm: 2,
          windowsRejected: 0,
          reachesSent: 1,
          sceneChecksMoved: 2,
          sceneChecksSteady: 0,
        },
      ],
    });
    showHub({ hub: placed, presentation: 'home', canManage });
    const notice = screen.getByText('Check camera position: Pantry').closest('[role="status"]')!;
    expect(within(notice as HTMLElement).getByRole('link', { name: linkName })).toHaveAttribute(
      'href',
      '/settings/cameras',
    );
  });

  it.each([
    [true, 'Confirm the camera notice'],
    [false, 'View status'],
  ])('tells Home which active camera waits for its clip OK (manager %s)', (canManage, linkName) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    const held = buildCameraHub({
      ...hubInput,
      cameras: hubInput.cameras.map((camera) => ({ ...camera, clipConsentCurrent: false })),
    });
    showHub({ hub: held, presentation: 'home', canManage });
    const notice = screen.getByText('Needs your OK: Pantry').closest('[role="status"]')!;
    expect(within(notice as HTMLElement).getByRole('link', { name: linkName })).toHaveAttribute(
      'href',
      '/settings/cameras',
    );
  });

  it('names no camera on Home whose clip OK is current, or under a plan pause', () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    showHub({ hub, presentation: 'home' });
    expect(screen.queryByText(/Needs your OK:/)).toBeNull();
    cleanup();
    const held = buildCameraHub({
      ...hubInput,
      cameras: hubInput.cameras.map((camera) => ({ ...camera, clipConsentCurrent: false })),
    });
    showHub({ hub: held, presentation: 'home', monitoringBlocked: true });
    expect(screen.queryByText(/Needs your OK:/)).toBeNull();
  });

  it('drops the Home position notice once this computer reports the video stalled', async () => {
    // Moving the camera does not fix a stalled picture; the video line takes over.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    const placed = buildCameraHub({
      ...hubInput,
      placementSummaries: [
        {
          cameraId: 'c',
          monitoredSeconds: 3_600,
          windowsInsidePalm: 2,
          windowsRejected: 0,
          reachesSent: 1,
          sceneChecksMoved: 2,
          sceneChecksSteady: 0,
        },
      ],
    });
    window.electronAPI = {
      platform: 'win32',
      getAppVersion: vi.fn().mockResolvedValue('1.1.62'),
      getCameraStatus: vi.fn().mockResolvedValue(interrupted),
      onCameraUpdate: vi.fn().mockReturnValue(() => undefined),
      getCameraLiveFrame: vi.fn().mockResolvedValue({ cameraId: 'c', state: 'unavailable' }),
      restartCameraHelper: vi.fn().mockResolvedValue(interrupted),
      switchCameraWorkspace: vi.fn().mockResolvedValue(interrupted),
      openCameraSetup: vi.fn().mockResolvedValue(undefined),
      openExternal: vi.fn().mockResolvedValue(undefined),
      getOpenAtLogin: vi.fn().mockResolvedValue(true),
      setOpenAtLogin: vi.fn().mockResolvedValue(true),
    };
    showHub({ hub: placed, presentation: 'home' });
    // The cloud's answer first, before this computer has said anything.
    expect(screen.getByText('Check camera position: Pantry')).toBeVisible();

    expect(await screen.findByText('Check camera monitoring')).toBeVisible();
    // The notice goes on the render after the warning appears.
    await waitFor(() => expect(screen.queryByText(/Check camera position:/)).toBeNull());
  });

  it('shows no position notice on the full page, where the row says it, or under a plan pause', () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Activity is unavailable'));
    const placed = buildCameraHub({
      ...hubInput,
      placementSummaries: [
        {
          cameraId: 'c',
          monitoredSeconds: 3_600,
          windowsInsidePalm: 2,
          windowsRejected: 0,
          reachesSent: 1,
          sceneChecksMoved: 2,
          sceneChecksSteady: 0,
        },
      ],
    });
    const full = showHub({ hub: placed });
    expect(screen.queryByText(/Check camera position:/)).toBeNull();
    full.unmount();
    showHub({ hub: placed, presentation: 'home', monitoringBlocked: true });
    expect(screen.queryByText(/Check camera position:/)).toBeNull();
  });

  it('keeps the cloud status in a browser without contacting localhost', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    showHub();
    expect(screen.getByRole('heading', { name: 'Your camera is watching.' })).toBeVisible();
    expect(screen.getByText('View on the facility computer')).toBeVisible();
    expect(screen.getByText('Watching \u00b7 no events yet')).toBeVisible();
    expect(screen.queryByText('Not processing')).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('Home and camera settings separation', () => {
  it.each([
    [1, 'single'],
    [2, 'two'],
    [3, 'three'],
    [4, 'two'],
    [5, 'three'],
    [6, 'three'],
    [9, 'three'],
    [10, 'three'],
  ] as const)(
    'renders %i cameras in the responsive %s grid, each named in its lower left before a picture arrives',
    (count, layout) => {
      const camera = hubInput.cameras[0]!;
      showHub({
        presentation: 'home',
        hub: buildCameraHub({
          ...hubInput,
          cameras: Array.from({ length: count }, (_, index) => ({
            ...camera,
            id: `camera-${index + 1}`,
            createdAt: new Date(Date.parse('2026-09-01T00:00:00Z') + index * 1000).toISOString(),
          })),
        }),
      });
      const gallery = screen.getByRole('region', { name: 'Room camera views' });
      const grid = gallery.querySelector('.cam-live-grid');
      expect(grid).toHaveAttribute('data-home-layout', layout);
      expect(grid).toHaveAttribute('data-home-count', String(count));
      expect(grid?.querySelectorAll('.cam-live-card')).toHaveLength(count);
      // No live picture in a browser, yet every tile keeps the live tile's overlays:
      // its room in the lower left, its status pill and its full-view control.
      // Cameras sharing a room stay separate tiles, told apart by their saved names.
      const locations = [...(grid?.querySelectorAll('.cam-live-location') ?? [])];
      expect(locations).toHaveLength(count);
      for (const location of locations) {
        expect(location.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
      }
      const areas = locations.map(
        (location) => location.querySelector('.cam-live-location-area')?.textContent ?? null,
      );
      expect(areas.sort()).toEqual(
        count === 1
          ? [null]
          : Array.from({ length: count }, (_, index) => `Pantry ${index + 1}`).sort(),
      );
      expect(grid?.querySelectorAll('.cam-live-footer h3')).toHaveLength(0);
      expect(within(gallery).getAllByText('Not live here')).toHaveLength(count);
      expect(
        within(gallery).getAllByRole('button', { name: /^Enlarge .* live view$/ }),
      ).toHaveLength(count);
      expect(screen.getAllByRole('link', { name: 'Add camera' })).toHaveLength(1);
    },
  );

  it('keeps cameras and pending reviews on Home while moving management out', () => {
    showHub({ presentation: 'home', hub: { ...hub, totalPendingReviews: 7 } });
    expect(screen.getByRole('region', { name: 'Room camera views' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Add camera' })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
    expect(screen.getByRole('link', { name: 'Review 7' })).toHaveAttribute(
      'href',
      '/inventory/review',
    );
    expect(screen.queryByRole('region', { name: 'Monitoring status' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Your cameras' })).toBeNull();
  });
  it('shows an admin-paused camera as Paused on Home, with the hub’s Resume monitoring', () => {
    const camera = hubInput.cameras[0]!;
    showHub({
      presentation: 'home',
      hub: buildCameraHub({ ...hubInput, cameras: [{ ...camera, status: 'paused' }] }),
    });
    const gallery = screen.getByRole('region', { name: 'Room camera views' });
    expect(within(gallery).getByText('Paused', { exact: true })).toHaveClass('pm-pill', 'is-warn');
    expect(within(gallery).getByText('Camera paused')).toBeVisible();
    expect(within(gallery).getByRole('button', { name: 'Resume monitoring' })).toBeVisible();
    expect(within(gallery).queryByText('Not live here')).toBeNull();
  });
  it('shows one Add camera control on Home however many cameras there are', () => {
    const camera = hubInput.cameras[0]!;
    showHub({
      presentation: 'home',
      hub: buildCameraHub({
        ...hubInput,
        cameras: [
          { ...camera, id: 'c1', createdAt: '2026-09-01T00:00:00Z' },
          { ...camera, id: 'c2', createdAt: '2026-09-02T00:00:00Z' },
          { ...camera, id: 'c3', createdAt: '2026-09-03T00:00:00Z' },
        ],
      }),
    });
    expect(screen.getAllByRole('link', { name: 'Add camera' })).toHaveLength(1);
  });
  it('keeps management in settings without rendering a second live gallery', () => {
    showHub({ presentation: 'settings' });
    expect(screen.getByRole('region', { name: 'Camera workspace' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Manage Pantry' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Camera views' })).toBeNull();
  });
});
