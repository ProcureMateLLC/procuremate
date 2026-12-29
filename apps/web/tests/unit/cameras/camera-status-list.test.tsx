import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CameraStatusList } from '@/app/(app)/camera/_components/camera-status-list';
import { buildCameraHub, type CameraHubModel } from '@/lib/cameras/camera-hub';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: () => Promise.resolve(),
    setQueriesData: () => undefined,
  }),
}));
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: toastSuccess, error: toastError }),
}));
const confirmFn = vi.fn(() => Promise.resolve(true));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmFn }));

const cameras: CameraHubModel['cameras'] = [
  {
    id: 'error',
    label: 'Loading dock',
    identity: null,
    connectionType: 'rtsp',
    state: 'error',
    pill: { label: 'Needs attention', tone: 'is-err', showsLastEvent: false },
    room: { id: 'room-1', name: 'Dock' },
    lastSeenAt: null,
    latestInferenceAt: null,
    pendingReviewCount: 0,
    unrecognizedCount: 0,
    lastError: 'Camera view is blocked',
    nextAction: { kind: 'link', label: 'Check camera', href: '/camera/connect' },
    rediscoverable: true,
    clipConsentNeeded: false,
  },
  {
    id: 'paused',
    label: 'Pantry',
    identity: null,
    connectionType: 'rtsp',
    state: 'paused',
    pill: { label: 'Paused', tone: 'is-warn', showsLastEvent: false },
    room: { id: 'room-2', name: 'Pantry' },
    lastSeenAt: '2026-07-30T12:00:00Z',
    latestInferenceAt: '2026-07-30T11:59:00Z',
    pendingReviewCount: 2,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: { kind: 'resume', label: 'Resume monitoring', cameraId: 'paused' },
    rediscoverable: true,
    clipConsentNeeded: false,
  },
  {
    id: 'watching',
    label: 'Supply shelf',
    identity: null,
    connectionType: 'rtsp',
    state: 'monitoring',
    pill: { label: 'Watching · last event 12m ago', tone: 'is-pos', showsLastEvent: true },
    room: { id: 'room-3', name: 'Supply room' },
    lastSeenAt: '2026-07-30T12:00:00Z',
    latestInferenceAt: '2026-07-30T11:48:00Z',
    pendingReviewCount: 0,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: null,
    rediscoverable: true,
    clipConsentNeeded: false,
  },
];

const rooms: CameraHubModel['assignableRooms'] = [{ id: 'room-9', name: 'Stock room' }];

/**
 * A legacy browser camera exactly as the hub now describes one. Built through
 * `buildCameraHub` rather than written out, so these rows can never claim a
 * capture link or a next action the real model would not produce.
 */
function retiredBrowserCamera(
  connectionType: 'webcam' | 'phone',
  id: string,
): CameraHubModel['cameras'][number] {
  const hub = buildCameraHub({
    now: new Date('2026-07-30T12:00:00.000Z'),
    minimumAgentVersion: null,
    agents: [],
    hostedInferenceEnabled: true,
    cameras: [
      {
        id,
        status: 'active',
        connectionType,
        roomId: 'room-3',
        agentRef: null,
        lastSeenAt: '2026-07-30T09:00:00.000Z',
      },
    ],
    rooms: [{ id: 'room-3', name: 'Supply room' }],
    latestInferences: [],
    pendingReviewCounts: {},
  });
  return hub.cameras[0]!;
}

function renderList(canManage = true) {
  return render(
    <CameraStatusList
      cameras={cameras}
      assignableRooms={rooms}
      canManage={canManage}
      helperLastHeartbeatAt={null}
    />,
  );
}

/**
 * Opens the "⋯" menu for a camera. Radix DropdownMenu opens on pointerdown (not
 * click) and portals into <body>; `screen` queries document.body, so the items are
 * still reachable.
 */
async function openMenu(name: RegExp) {
  fireEvent.pointerDown(
    screen.getByRole('button', { name }),
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  await screen.findByRole('menu');
}

beforeEach(() => {
  vi.restoreAllMocks();
  refresh.mockClear();
  toastError.mockClear();
  toastSuccess.mockClear();
  confirmFn.mockClear();
  confirmFn.mockResolvedValue(true);
});

describe('<CameraStatusList>', () => {
  it('shows a real empty state without repeating the page-level add action', () => {
    render(
      <CameraStatusList
        cameras={[]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByRole('heading', { name: /no cameras connected/i })).toBeInTheDocument();
    expect(screen.getByText(/add a camera to start watching/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /add camera/i })).not.toBeInTheDocument();
  });

  it('does not tell staff to add a camera, which they cannot do', () => {
    // Staff get no Add camera button. The Monitoring panel above the list tells
    // them who can add one, so the empty row does not repeat it.
    render(
      <CameraStatusList
        cameras={[]}
        assignableRooms={rooms}
        canManage={false}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByRole('heading', { name: /no cameras connected/i })).toBeInTheDocument();
    expect(screen.queryByText(/add a camera/i)).not.toBeInTheDocument();
  });

  it('shows room, exact state, actionable error, and review link', () => {
    renderList();
    expect(screen.getByText('Loading dock')).toBeInTheDocument();
    expect(screen.getByText(/^Dock ·/)).toBeInTheDocument();
    expect(screen.getByText(/no inventory changes detected yet/i)).toBeInTheDocument();
    expect(screen.getByText('Camera view is blocked')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /review 2/i })).toHaveAttribute(
      'href',
      '/inventory/review?camera=paused',
    );
  });

  it('offers area editing while a network camera is watching', async () => {
    renderList();
    await openMenu(/manage supply shelf/i);
    expect(screen.getByRole('menuitem', { name: 'Edit watched area' })).toHaveAttribute(
      'href',
      '/camera/connect?edit_camera=watching',
    );
  });

  it('renders the watching pill once, without repeating the age in the meta line', () => {
    renderList();
    expect(screen.getByText('Watching · last event 12m ago')).toBeInTheDocument();
    // The pill carries the last-event age for a watching camera, so the meta
    // line stays room-only — the same fact must not appear twice in one row.
    expect(screen.getByText('Supply room · Network camera')).toBeInTheDocument();
    expect(screen.queryByText(/Supply room.*last event/i)).not.toBeInTheDocument();
  });

  it('resumes a paused camera through the existing API', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    renderList();
    fireEvent.click(screen.getByRole('button', { name: /resume monitoring/i }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cameras/paused',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'active' }) }),
    );
  });

  it('shows status and review work to staff but no camera-management controls', () => {
    renderList(false);
    expect(screen.getByText('Camera view is blocked')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /review 2/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /resume monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /check camera/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /manage/i })).not.toBeInTheDocument();
  });

  it('keeps safe row management available without linking to gated setup routes', async () => {
    render(
      <CameraStatusList
        cameras={cameras}
        assignableRooms={rooms}
        canManage
        helperSetupEnabled={false}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.queryByRole('link', { name: /check camera/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /use this device/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^add camera$/i })).not.toBeInTheDocument();
    await openMenu(/manage loading dock/i);
    expect(screen.queryByRole('menuitem', { name: /^rename$/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('menuitem', { name: /update camera login/i }),
    ).not.toBeInTheDocument();
  });

  it('does not expose the Desktop install while network-camera setup is gated', () => {
    render(
      <CameraStatusList
        cameras={[
          {
            ...cameras[0]!,
            nextAction: {
              kind: 'link',
              label: 'Get ProcureMate Desktop',
              href: '/desktop',
            },
          },
        ]}
        assignableRooms={rooms}
        canManage
        helperSetupEnabled={false}
        helperLastHeartbeatAt={null}
      />,
    );

    expect(
      screen.queryByRole('link', { name: /get procuremate desktop/i }),
    ).not.toBeInTheDocument();
  });

  it('explains catalog misses as proposed changes against the selected shelf area', () => {
    render(
      <CameraStatusList
        cameras={[{ ...cameras[2]!, unrecognizedCount: 2 }]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByText(/can become proposed updates/i)).toBeVisible();
    expect(screen.getByText(/selected shelf area/i)).toBeVisible();
    expect(screen.queryByText(/it only counts items/i)).not.toBeInTheDocument();
  });

  it('keeps setup available without asking for a camera name', () => {
    render(
      <CameraStatusList
        cameras={[
          {
            ...cameras[0]!,
            id: 'discovered',
            label: 'Acme Cam-1',
            state: 'needs_setup',
            pill: { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false },
          },
        ]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.queryByRole('button', { name: /name camera/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /check camera/i })).toBeInTheDocument();
  });

  it.each([true, false])(
    'says plainly that a browser camera was retired and points to removing it (setup enabled: %s)',
    async (helperSetupEnabled) => {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const { container } = render(
        <CameraStatusList
          cameras={[retiredBrowserCamera('webcam', 'webcam-1')]}
          assignableRooms={rooms}
          canManage
          helperSetupEnabled={helperSetupEnabled}
          helperLastHeartbeatAt={null}
        />,
      );

      expect(screen.getByText('Retired')).toBeInTheDocument();
      expect(screen.getByText(/no longer supported/i)).toBeVisible();
      expect(screen.getByText(/manage → remove camera/i)).toBeVisible();
      // Nothing more will arrive, so the row never says "yet".
      expect(screen.getByText('Supply room · Webcam')).toBeInTheDocument();
      expect(screen.queryByText(/detected yet/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /open camera/i })).not.toBeInTheDocument();
      expect(container.querySelector('a[href*="/webcam"]')).toBeNull();

      // The existing removal is the next step. Its confirmation promises no
      // Restore (the hidden list offers a browser camera none) and no monitoring
      // to stop (it was not watching).
      await openMenu(/manage supply room/i);
      fireEvent.click(screen.getByRole('menuitem', { name: /remove camera/i }));
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith('/api/cameras/webcam-1', { method: 'DELETE' }),
      );
      expect(confirmFn).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining('Webcam and phone cameras can’t be restored'),
        }),
      );
      expect(confirmFn).not.toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringMatching(/monitoring stops|until you restore/i),
        }),
      );
    },
  );

  it('offers a retired browser camera only its removal, with nothing that cannot work', async () => {
    render(
      <CameraStatusList
        cameras={[retiredBrowserCamera('webcam', 'webcam-1')]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    await openMenu(/manage supply room/i);

    // The zone editor and snapshots page were retired with browser capture.
    expect(screen.queryByRole('menuitem', { name: /edit zones/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /view snapshots/i })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /remove camera/i })).toBeInTheDocument();
    // A retired camera cannot watch, so pausing it or moving it to a room would be
    // controls that change nothing.
    expect(screen.queryByRole('menuitem', { name: /open webcam/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /change room/i })).not.toBeInTheDocument();
    for (const item of screen.getAllByRole('menuitem')) {
      expect(item.getAttribute('href') ?? '').not.toMatch(/\/webcam$|\/camera\/add/);
    }
    // With no setup items between them, the two dividers must not stack.
    expect(screen.getAllByRole('separator')).toHaveLength(1);
  });

  it('offers no pause or room move for a browser camera the hub still reads as watching', async () => {
    // Possible for a few minutes after retirement. A paused one would read as
    // Retired with no Resume, so pause is never offered — Argus refuses it too.
    const watching = buildCameraHub({
      now: new Date('2026-07-30T12:00:00.000Z'),
      minimumAgentVersion: null,
      agents: [],
      hostedInferenceEnabled: true,
      cameras: [
        {
          id: 'webcam-1',
          status: 'active',
          connectionType: 'webcam',
          roomId: 'room-3',
          agentRef: null,
          lastSeenAt: '2026-07-30T11:59:00.000Z',
        },
      ],
      rooms: [{ id: 'room-3', name: 'Supply room' }],
      latestInferences: [],
      pendingReviewCounts: {},
    }).cameras[0]!;
    render(
      <CameraStatusList
        cameras={[watching]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    await openMenu(/manage supply room/i);
    expect(screen.queryByRole('menuitem', { name: /monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /change room/i })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /remove camera/i })).toBeInTheDocument();
  });

  it('labels a phone camera truthfully', async () => {
    render(
      <CameraStatusList
        cameras={[{ ...retiredBrowserCamera('phone', 'phone-1'), label: 'Receiving phone' }]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    expect(screen.getByText(/^Supply room · Phone camera/)).toBeInTheDocument();
    await openMenu(/manage receiving phone/i);
    expect(screen.queryByRole('menuitem', { name: /open phone camera/i })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /remove camera/i })).toBeInTheDocument();
  });

  it('links to room setup instead of hiding assignment when no rooms exist', async () => {
    render(
      <CameraStatusList
        cameras={[cameras[0]!]}
        assignableRooms={[]}
        roomCount={0}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    await openMenu(/manage loading dock/i);
    expect(screen.getByRole('menuitem', { name: /create a room to assign/i })).toHaveAttribute(
      'href',
      '/locations',
    );
  });

  it('deletes a camera through the endpoint that had no caller', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    renderList();
    await openMenu(/manage loading dock/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /remove camera/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(confirmFn).toHaveBeenCalled();
    expect(confirmFn).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining(
          'Deleted cameras without history may appear again on a network scan',
        ),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/cameras/error', { method: 'DELETE' });
  });

  it('does not delete when the confirmation is cancelled', async () => {
    // Without this, removing the `if (!ok) return` guard keeps the whole suite green
    // while "Remove camera" → "Cancel" deletes the camera anyway.
    confirmFn.mockResolvedValue(false);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    renderList();
    await openMenu(/manage loading dock/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /remove camera/i }));
    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps pending review work when removing a camera', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    renderList();
    await openMenu(/manage pantry/i);
    // The queue link stays available as a non-blocking signpost above removal.
    expect(screen.getByRole('menuitem', { name: /review 2 detections/i })).toHaveAttribute(
      'href',
      '/inventory/review?camera=paused',
    );
    fireEvent.click(screen.getByRole('menuitem', { name: /^remove camera$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(confirmFn).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining(
          'detection history, saved images and pending reviews are kept',
        ),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/cameras/paused', { method: 'DELETE' });
  });

  it('keeps removed-camera reviews reachable and restores only on an explicit click', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    render(
      <CameraStatusList
        cameras={[]}
        dismissedCameras={[cameras[1]!]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );
    const summary = screen.getByText('Removed and dismissed cameras (1)');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(screen.getByRole('link', { name: 'Review 2' })).toHaveAttribute(
      'href',
      '/inventory/review?camera=paused',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restore Pantry' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/cameras/paused',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ setup_dismissed: false }),
        }),
      ),
    );
  });

  it('offers no Restore for a removed browser camera, only its reviews', () => {
    // Restoring it would only bring it back as Retired, with removal as its one
    // next step.
    const removed = { ...retiredBrowserCamera('webcam', 'webcam-1'), pendingReviewCount: 1 };
    render(
      <CameraStatusList
        cameras={[]}
        dismissedCameras={[removed]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );
    fireEvent.click(screen.getByText('Removed and dismissed cameras (1)'));
    expect(screen.getByRole('link', { name: 'Review 1' })).toHaveAttribute(
      'href',
      '/inventory/review?camera=webcam-1',
    );
    expect(screen.queryByRole('button', { name: /restore/i })).not.toBeInTheDocument();
  });

  it.each([true, false])(
    'keeps a single camera’s review work on the hub action (manager: %s)',
    (canManage) => {
      render(
        <CameraStatusList
          cameras={[cameras[1]!]}
          assignableRooms={rooms}
          canManage={canManage}
          helperLastHeartbeatAt={null}
        />,
      );
      expect(screen.queryByRole('link', { name: /review 2/i })).not.toBeInTheDocument();
    },
  );

  it('uses the room-derived label without offering a rename action', async () => {
    renderList();
    expect(screen.getByRole('heading', { name: 'Loading dock' })).toBeInTheDocument();
    await openMenu(/manage loading dock/i);
    expect(screen.queryByRole('menuitem', { name: /^rename$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /change room/i })).toBeInTheDocument();
  });

  it('moves a camera through room assignment without acknowledging clip sharing', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    renderList();
    await openMenu(/manage loading dock/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /change room/i }));
    const picker = await screen.findByRole('combobox', { name: /room for loading dock/i });
    fireEvent.change(picker, { target: { value: 'room-9' } });
    fireEvent.submit(picker);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/room',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          camera_id: 'error',
          room_id: 'room-9',
        }),
      }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Camera moved to Stock room. It keeps its watched area. Redraw it in camera setup if the camera itself moved.',
      ),
    );
  });

  it.each([
    ['paused', 'Camera moved to Stock room. It stays paused.'],
    ['needs_setup', 'Camera assigned to Stock room. Finish setup to start watching.'],
  ] as const)('explains the preserved %s state after room assignment', async (state, message) => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
    render(
      <CameraStatusList
        cameras={[
          { ...cameras[1]!, state, room: state === 'needs_setup' ? null : cameras[1]!.room },
        ]}
        assignableRooms={rooms}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );
    await openMenu(/manage pantry/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /change room|assign a room/i }));
    const picker = await screen.findByRole('combobox', { name: /room for pantry/i });
    fireEvent.change(picker, { target: { value: 'room-9' } });
    fireEvent.submit(picker);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(message));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/room',
      expect.objectContaining({
        body: JSON.stringify({ camera_id: 'paused', room_id: 'room-9' }),
      }),
    );
  });

  it('marks a room that already has a camera unavailable and excludes the current room', async () => {
    // One network camera per room until PM-554; the paused Pantry camera still
    // holds its room, and set_room_camera refuses a second (20261018190000).
    render(
      <CameraStatusList
        cameras={cameras}
        assignableRooms={[
          { id: 'room-1', name: 'Dock' },
          { id: 'room-2', name: 'Pantry' },
          { id: 'room-9', name: 'Stock room' },
        ]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );
    await openMenu(/manage loading dock/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /change room/i }));
    expect(await screen.findByRole('combobox', { name: /room for loading dock/i })).toHaveValue(
      'room-9',
    );
    expect(screen.getByRole('option', { name: 'Pantry (has a camera)' })).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'Dock' })).not.toBeInTheDocument();
  });

  it('signposts credential re-entry for a network camera', async () => {
    // The form itself can only live where the loopback bridge is reachable; the hub
    // just has to make it findable instead of leaving a rotated password unrecoverable.
    renderList();
    await openMenu(/manage loading dock/i);
    expect(screen.getByRole('menuitem', { name: /update camera login/i })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
  });

  it('surfaces the server message when a mutation fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { message: 'Camera is still busy' } }), {
        status: 409,
      }),
    );
    renderList();
    await openMenu(/manage loading dock/i);
    fireEvent.click(screen.getByRole('menuitem', { name: /pause monitoring/i }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith('Could not pause monitoring', 'Camera is still busy');
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('clip reading confirmation', () => {
  const instruction =
    'An owner or manager needs to turn on clip reading for this camera on the Cameras page in ProcureMate Desktop.';
  function consentCamera(paused = false): CameraHubModel['cameras'][number] {
    return {
      ...cameras[paused ? 1 : 0]!,
      clipConsentNeeded: true,
      lastError: paused ? null : instruction,
      nextAction: paused
        ? { kind: 'resume', label: 'Resume monitoring', cameraId: 'paused' }
        : { kind: 'consent', label: 'Confirm the camera notice', cameraId: 'error' },
    };
  }
  function show(paused = false, canManage = true, inferenceDisabled = false) {
    return render(
      <CameraStatusList
        cameras={[consentCamera(paused)]}
        assignableRooms={rooms}
        canManage={canManage}
        helperLastHeartbeatAt={null}
        inferenceDisabled={inferenceDisabled}
      />,
    );
  }
  it('never says clip reading is on while it is off for the workspace', async () => {
    confirmFn.mockResolvedValue(true);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    show(false, true, true);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm the camera notice' }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Notice confirmed for Loading dock. It will watch, but product reading stays off until ProcureMate switches it on.',
      ),
    );
    expect(toastSuccess).not.toHaveBeenCalledWith(expect.stringContaining('Clip reading is on'));
  });
  it.each([false, true])(
    'shows the Gemini notice for consent and sends only after confirm (%s)',
    async (confirmed) => {
      confirmFn.mockResolvedValue(confirmed);
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('{}', { status: 200 }));
      show();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm the camera notice' }));
      await waitFor(() =>
        expect(confirmFn).toHaveBeenCalledWith(
          expect.objectContaining({ description: expect.stringContaining('Google Gemini') }),
        ),
      );
      if (!confirmed) {
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() =>
        expect(toastSuccess).toHaveBeenCalledWith(
          'Clip reading is on for Loading dock. It starts the next time ProcureMate Desktop checks in.',
        ),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/ui/cameras/clip-consent',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            camera_id: 'error',
            clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
          }),
        }),
      );
    },
  );
  it.each([false, true])(
    'records consent before resuming, only after confirm (%s)',
    async (confirmed) => {
      confirmFn.mockResolvedValue(confirmed);
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response('{}', { status: 200 })));
      show(true);
      fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
      await waitFor(() =>
        expect(confirmFn).toHaveBeenCalledWith(
          expect.objectContaining({ confirmLabel: 'Resume monitoring' }),
        ),
      );
      if (!confirmed) {
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Monitoring resumed'));
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        '/api/ui/cameras/clip-consent',
        '/api/cameras/paused',
      ]);
      expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PATCH');
    },
  );
  it('does not resume when recording consent fails', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'Try again' } }), { status: 409 }),
      );
    show(true);
    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/ui/cameras/clip-consent']);
  });
  it('shows staff the owner or manager instruction without a consent button', () => {
    show(false, false);
    expect(screen.getByText(instruction)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm the camera notice' })).toBeNull();
  });
  it('resumes a confirmed camera without a dialog', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    renderList();
    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Monitoring resumed'));
    expect(confirmFn).not.toHaveBeenCalled();
  });
});
