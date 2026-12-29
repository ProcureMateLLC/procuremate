import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { ToastProvider } from '@/components/ui/toast';
import { CameraLiveView } from '../camera-live-view';
import { CameraLiveActivityProvider, refreshCameraLiveActivity } from '../camera-live-activity';
import type { CameraLiveFrame, ElectronAPI } from '@/lib/platform';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const jpeg = 'data:image/jpeg;base64,/9j/AA==';
const getFrame = vi.fn<(id: string) => Promise<CameraLiveFrame>>();
const decodeFrame = vi.fn<() => Promise<void>>();
const openSetup = vi.fn().mockResolvedValue(undefined);
let resetLiveView: () => void = () => undefined;
const unsubscribeLiveReset = vi.fn();
function installDesktop(withPreview = true) {
  window.electronAPI = {
    platform: 'darwin',
    getAppVersion: vi.fn(),
    getCameraStatus: vi.fn(),
    restartCameraHelper: vi.fn(),
    switchCameraWorkspace: vi.fn(),
    openCameraSetup: openSetup,
    onCameraUpdate: vi.fn(),
    openExternal: vi.fn(),
    getOpenAtLogin: vi.fn(),
    setOpenAtLogin: vi.fn(),
    ...(withPreview
      ? {
          getCameraLiveFrame: getFrame,
          onCameraLiveReset: (callback: () => void) => {
            resetLiveView = callback;
            return unsubscribeLiveReset;
          },
        }
      : {}),
  } satisfies ElectronAPI;
}
const show = (canManage = true) =>
  render(<CameraLiveView cameraId="cam-1" label="Pantry" canManage={canManage} />);
const freshFrame = (): CameraLiveFrame => ({
  cameraId: 'cam-1',
  state: 'live',
  dataUrl: jpeg,
  capturedAt: new Date().toISOString(),
});

beforeEach(() => {
  vi.useFakeTimers();
  getFrame.mockReset();
  decodeFrame.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode = decodeFrame;
    },
  );
  openSetup.mockClear();
  resetLiveView = () => undefined;
  unsubscribeLiveReset.mockClear();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => {
  cleanup();
  delete window.electronAPI;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

const homeTile = (label = 'Pantry 2') => (
  <CameraLiveView
    cameraId="cam-1"
    label={label}
    canManage
    room={{ id: 'room-1', name: 'Pantry' }}
    variant="thumbnail"
    homeTile
  />
);

describe('CameraLiveView Home tile', () => {
  it('labels a Home tile in its lower left with a live picture and without one', async () => {
    installDesktop();
    getFrame.mockResolvedValue(freshFrame());
    const { container, unmount } = render(homeTile());
    await settle();
    fireEvent.load(screen.getByRole('img'));
    expect(container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(container.querySelector('.cam-live-location-area')).toHaveTextContent('Pantry 2');
    // The room label shares one bottom row with the model's activity pill.
    expect(container.querySelector('.cam-live-overlay-row > .cam-live-location')).not.toBeNull();
    expect(container.querySelector('.cam-live-picture')).not.toHaveClass('is-frameless');
    expect(container.querySelector('.cam-live-footer h3')).toBeNull();
    unmount();

    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    const empty = render(homeTile());
    await settle();
    expect(empty.container.querySelector('.cam-live-picture')).toHaveClass('is-frameless');
    expect(empty.container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(empty.container.querySelector('.cam-live-location-area')).toHaveTextContent('Pantry 2');
    expect(empty.container.querySelector('.cam-live-footer h3')).toBeNull();
    // The room link stays in the footer.
    expect(screen.getByRole('link', { name: 'View room' })).toHaveAttribute(
      'href',
      '/locations/room-1',
    );
  });

  it('names a lone camera by its room alone, without inventing an area', async () => {
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    const { container } = render(homeTile('Pantry'));
    await settle();
    expect(container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(container.querySelector('.cam-live-location-area')).toBeNull();
  });

  it.each([
    [{ cameraId: 'cam-1', state: 'starting' }, 'Connecting', 'Opening live view…'],
    [{ cameraId: 'cam-1', state: 'offline' }, 'Interrupted', 'Live view interrupted'],
    [{ cameraId: 'cam-1', state: 'unavailable' }, 'Not live here', 'Live view unavailable here'],
  ] as [CameraLiveFrame, string, string][])(
    'keeps the status pill and full view before a picture: %j',
    async (frame, pill, title) => {
      installDesktop();
      getFrame.mockResolvedValue(frame);
      render(homeTile());
      await settle();
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.getByText(pill, { exact: true })).toHaveClass('pm-pill');
      expect(screen.queryByText('Live', { exact: true })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' }));
      const dialog = screen.getByRole('dialog', { name: 'Pantry 2 · Live view' });
      expect(within(dialog).getByText(title)).toBeVisible();
    },
  );

  it('says Live view paused, never Paused, while the tab is hidden', async () => {
    installDesktop();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    const { container } = render(homeTile());
    await settle();
    expect(container.querySelector('.cam-live-thumbnail-status .pm-pill')).toHaveTextContent(
      /^Live view paused$/,
    );
    expect(screen.queryByText('Paused', { exact: true })).toBeNull();
    expect(screen.getByText('Come back to this tab to see a fresh picture.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' })).toBeVisible();
  });

  it('says plainly that an admin paused the camera, and resumes it from the tile', async () => {
    installDesktop();
    // The bridge answers `unavailable` for a paused camera; the tile must not echo it.
    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    refresh.mockClear();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ok: true, data: null }));
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ConfirmDialogProvider>
            <CameraLiveView
              cameraId="cam-1"
              label="Pantry 2"
              canManage
              room={{ id: 'room-1', name: 'Pantry' }}
              variant="thumbnail"
              homeTile
              paused
            />
          </ConfirmDialogProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await settle();
    const pill = container.querySelector('.cam-live-thumbnail-status .pm-pill');
    expect(pill).toHaveTextContent(/^Paused$/);
    expect(pill).toHaveClass('is-warn');
    expect(screen.getByText('Camera paused')).toBeVisible();
    expect(screen.queryByText(/Open ProcureMate on the computer/)).toBeNull();
    expect(screen.queryByText('Not live here')).toBeNull();
    expect(container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    await settle();
    await settle();
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/cameras/cam-1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'active' }) }),
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each([
    ['records the clip OK, then resumes', true],
    ['resumes nothing when the person cancels the notice', false],
  ])('asks for the clip OK before resuming a camera without one: %s', async (_case, accept) => {
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    refresh.mockClear();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ok: true, data: null }));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ConfirmDialogProvider>
            <CameraLiveView
              cameraId="cam-1"
              label="Pantry 2"
              canManage
              variant="thumbnail"
              paused
              clipConsentNeeded
            />
          </ConfirmDialogProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    // The same notice the Cameras list shows, with nothing sent before the answer.
    await settle();
    expect(screen.getByText('Send camera clips to identify products?')).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalledWith('/api/cameras/cam-1', expect.anything());
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: accept ? 'Resume monitoring' : 'Cancel',
      }),
    );
    await settle();
    await settle();
    const urls = fetchSpy.mock.calls.map(([url]) =>
      typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
    );
    if (accept) {
      expect(urls).toEqual(['/api/ui/cameras/clip-consent', '/api/cameras/cam-1']);
    } else {
      expect(urls).toEqual([]);
    }
    fetchSpy.mockRestore();
  });

  it('tells staff to ask an admin, even in a browser', async () => {
    render(
      <ToastProvider>
        <CameraLiveView
          cameraId="cam-1"
          label="Pantry 2"
          canManage={false}
          room={{ id: 'room-1', name: 'Pantry' }}
          variant="thumbnail"
          homeTile
          paused
        />
      </ToastProvider>,
    );
    await settle();
    expect(screen.getByText('Camera paused')).toBeVisible();
    expect(screen.getByText('Ask an admin to resume monitoring.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume monitoring' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Get ProcureMate Desktop' })).toBeNull();
  });

  it.each([
    ['records the OK and resumes nothing', true],
    ['sends nothing when the person cancels the notice', false],
  ])(
    'asks for the clip OK on an active camera held for it, never blaming this computer: %s',
    async (_case, accept) => {
      installDesktop();
      // Desktop has no configuration for a held camera, so it answers `unavailable`.
      getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
      refresh.mockClear();
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ ok: true, data: null }));
      const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <ConfirmDialogProvider>
              <CameraLiveView
                cameraId="cam-1"
                label="Pantry 2"
                canManage
                room={{ id: 'room-1', name: 'Pantry' }}
                variant="thumbnail"
                homeTile
                clipConsentNeeded
              />
            </ConfirmDialogProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
      await settle();
      const pill = container.querySelector('.cam-live-thumbnail-status .pm-pill');
      expect(pill).toHaveTextContent(/^Needs your OK$/);
      expect(pill).toHaveClass('is-warn');
      expect(screen.queryByText(/Open ProcureMate on the computer/)).toBeNull();
      expect(screen.queryByText('Not live here')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Resume monitoring' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Confirm the camera notice' }));
      await settle();
      expect(screen.getByText('Send camera clips to identify products?')).toBeVisible();
      expect(fetchSpy).not.toHaveBeenCalled();
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', {
          name: accept ? 'Confirm the camera notice' : 'Cancel',
        }),
      );
      await settle();
      await settle();
      const urls = fetchSpy.mock.calls.map(([url]) =>
        typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      );
      // Recording the OK is the whole step: the camera is already active.
      expect(urls).toEqual(accept ? ['/api/ui/cameras/clip-consent'] : []);
      expect(refresh).toHaveBeenCalledTimes(accept ? 1 : 0);
      fetchSpy.mockRestore();
    },
  );

  it('tells staff who confirms a held camera’s notice, even in a browser', async () => {
    render(
      <ToastProvider>
        <CameraLiveView
          cameraId="cam-1"
          label="Pantry 2"
          canManage={false}
          variant="thumbnail"
          homeTile
          clipConsentNeeded
        />
      </ToastProvider>,
    );
    await settle();
    expect(screen.getAllByText('Needs your OK').length).toBeGreaterThan(0);
    expect(
      screen.getByText('Ask an owner or manager to confirm the camera notice on the Cameras page.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm the camera notice' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Get ProcureMate Desktop' })).toBeNull();
  });

  it('keeps its overlays on a Desktop version that shows pictures only in setup', async () => {
    installDesktop(false);
    const { container } = render(homeTile());
    await settle();
    expect(container.querySelector('.cam-live-thumbnail-status .pm-pill')).toHaveTextContent(
      /^Not live here$/,
    );
    expect(screen.getByText('Live view opens in camera setup')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open camera setup' })).toBeVisible();
    expect(container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' })).toBeVisible();
  });

  it('keeps Try again working on an interrupted tile and returns focus from full view', async () => {
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'offline' });
    render(homeTile());
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();

    const enlarge = screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' });
    fireEvent.click(enlarge);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(enlarge).toHaveFocus();
  });

  it('keeps its overlays in a browser, beside the Desktop download', async () => {
    const { container } = render(homeTile());
    await settle();
    expect(container.querySelector('.cam-live-location-room')).toHaveTextContent('Pantry');
    expect(screen.getByText('Not live here', { exact: true })).toHaveClass('pm-pill');
    expect(screen.getByRole('link', { name: 'Get ProcureMate Desktop' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Enlarge Pantry 2 live view' })).toBeVisible();
  });

  it('leaves room-rail thumbnails without a picture as they were', async () => {
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'offline' });
    const { container } = render(
      <CameraLiveView cameraId="cam-1" label="Pantry" canManage variant="thumbnail" />,
    );
    await settle();
    expect(container.querySelector('.cam-live-location')).toBeNull();
    expect(container.querySelector('.cam-live-picture')).not.toHaveClass('is-frameless');
    expect(screen.queryByRole('button', { name: 'Enlarge Pantry live view' })).toBeNull();
    expect(container.querySelector('.cam-live-footer h3')).toHaveTextContent('Pantry');
  });
});

describe('CameraLiveView on the room page', () => {
  it('reads an admin pause from the live activity feed into its heading and message', async () => {
    const org = '20000000-0000-4000-8000-000000000001';
    const id = '00000000-0000-4000-8000-000000000001';
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
    // The feed says paused until the resume request succeeds.
    let resumed = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      if (init?.method === 'PATCH') {
        resumed = true;
        return Promise.resolve(Response.json({ ok: true, data: null }));
      }
      return Promise.resolve(
        Response.json({
          ok: true,
          data: {
            organizationId: org,
            observedAt: new Date().toISOString(),
            cameras: [{ cameraId: id, state: resumed ? 'watching' : 'paused', events: [] }],
          },
        }),
      );
    });
    const activityReads = () =>
      fetchSpy.mock.calls.filter(
        ([url]) => typeof url === 'string' && url.startsWith('/api/cameras/live-activity'),
      ).length;
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ConfirmDialogProvider>
            <CameraLiveActivityProvider organizationId={org} cameraIds={[id]} runtime={null}>
              <CameraLiveView cameraId={id} label="Pantry" canManage />
            </CameraLiveActivityProvider>
          </ConfirmDialogProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    // React Query delivers its result on a timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(container.querySelector('.cam-live-heading .pm-pill')).toHaveTextContent(/^Paused$/);
    expect(screen.getByText('Camera paused')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Resume monitoring' })).toBeVisible();
    expect(screen.queryByText(/Open ProcureMate on the computer/)).toBeNull();

    // Resuming re-reads the feed at once: well inside its 5 s poll, the tile stops
    // saying Paused and no longer offers Resume.
    const readsBefore = activityReads();
    fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(activityReads()).toBeGreaterThan(readsBefore);
    expect(container.querySelector('.cam-live-heading .pm-pill')).not.toHaveTextContent(/^Paused$/);
    expect(screen.queryByText('Camera paused')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume monitoring' })).toBeNull();
  });

  it.each([
    ['clears a pause the page loaded with once the feed says it is watching', true, 'watching'],
    ['shows a pause made elsewhere once the feed says so', false, 'paused'],
  ] as const)('%s', async (_case, loadedPaused, feedState) => {
    const org = '20000000-0000-4000-8000-000000000001';
    const id = '00000000-0000-4000-8000-000000000001';
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          organizationId: org,
          observedAt: new Date().toISOString(),
          cameras: [{ cameraId: id, state: feedState, events: [] }],
        },
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ConfirmDialogProvider>
            <CameraLiveActivityProvider organizationId={org} cameraIds={[id]} runtime={null}>
              <CameraLiveView cameraId={id} label="Pantry" canManage paused={loadedPaused} />
            </CameraLiveActivityProvider>
          </ConfirmDialogProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    // Before the feed answers, the row the room page loaded with decides.
    expect(screen.queryByText('Camera paused') !== null).toBe(loadedPaused);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByText('Camera paused') !== null).toBe(feedState === 'paused');
  });

  it('keeps the tile and the activity pill agreeing on a pause after a poll fails', async () => {
    const org = '20000000-0000-4000-8000-000000000001';
    const id = '00000000-0000-4000-8000-000000000001';
    installDesktop();
    getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
    // Paused from another computer; the next poll fails (no retry, so the query errors).
    let polls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      polls += 1;
      return Promise.resolve(
        polls === 1
          ? Response.json({
              ok: true,
              data: {
                organizationId: org,
                observedAt: new Date().toISOString(),
                cameras: [{ cameraId: id, state: 'paused', events: [] }],
              },
            })
          : new Response(null, { status: 503 }),
      );
    });
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ConfirmDialogProvider>
            <CameraLiveActivityProvider organizationId={org} cameraIds={[id]} runtime={null}>
              <CameraLiveView cameraId={id} label="Pantry" canManage />
            </CameraLiveActivityProvider>
          </ConfirmDialogProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const agree = () => {
      expect(screen.getByText('Camera paused')).toBeVisible();
      expect(container.querySelector('.cam-live-activity')).toHaveAttribute('data-state', 'paused');
      expect(screen.queryByText(/Open ProcureMate on the computer/)).toBeNull();
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    agree();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(polls).toBeGreaterThan(1);
    agree();
  });

  describe('a pause or resume that succeeded holds when the next read fails', () => {
    const org = '20000000-0000-4000-8000-000000000001';
    const id = '00000000-0000-4000-8000-000000000001';
    // The feed answers once with `first`; every later read fails (no retry).
    function feedOnceThenFail(first: 'paused' | 'watching') {
      let reads = 0;
      return vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        // A pause, resume or recorded clip OK; only the feed's reads are GETs.
        if (init?.method === 'PATCH' || init?.method === 'POST')
          return Promise.resolve(Response.json({ ok: true, data: null }));
        reads += 1;
        return Promise.resolve(
          reads === 1
            ? Response.json({
                ok: true,
                data: {
                  organizationId: org,
                  observedAt: new Date().toISOString(),
                  cameras: [{ cameraId: id, state: first, events: [] }],
                },
              })
            : new Response(null, { status: 503 }),
        );
      });
    }
    function showTile(
      client: QueryClient,
      row: { paused?: boolean; clipConsentNeeded?: boolean } = {},
    ) {
      return render(
        <QueryClientProvider client={client}>
          <ToastProvider>
            <ConfirmDialogProvider>
              <CameraLiveActivityProvider organizationId={org} cameraIds={[id]} runtime={null}>
                <CameraLiveView cameraId={id} label="Pantry" canManage {...row} />
              </CameraLiveActivityProvider>
            </ConfirmDialogProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    }

    it('never flashes Needs your OK after a resume with the clip OK, before the page refreshes', async () => {
      installDesktop();
      getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
      feedOnceThenFail('paused');
      // The row the page loaded with: paused and missing its clip OK. The mocked
      // router never refreshes it, which is the moment before the new page lands.
      showTile(new QueryClient(), { paused: true, clipConsentNeeded: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByText('Camera paused')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
      await settle();
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Resume monitoring' }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText('Camera paused')).toBeNull();
      expect(screen.queryByText('Needs your OK')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm the camera notice' })).toBeNull();
    });

    it('stops saying Paused after Resume, even when the re-read returns 503', async () => {
      installDesktop();
      getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
      feedOnceThenFail('paused');
      showTile(new QueryClient());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByText('Camera paused')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Resume monitoring' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText('Camera paused')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Resume monitoring' })).toBeNull();
    });

    it('says Paused after a pause elsewhere on the page, even when the re-read returns 503', async () => {
      installDesktop();
      // The bridge has nothing for a paused camera; without the recorded pause the tile
      // would echo that as "open ProcureMate on the computer connected to this camera".
      getFrame.mockResolvedValue({ cameraId: id, state: 'unavailable' });
      feedOnceThenFail('watching');
      const client = new QueryClient();
      showTile(client);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.queryByText('Camera paused')).toBeNull();
      // What the Cameras list does once its pause request succeeds.
      await act(async () => {
        await refreshCameraLiveActivity(client, { cameraId: id, paused: true });
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByText('Camera paused')).toBeVisible();
      expect(screen.queryByText(/Open ProcureMate on the computer/)).toBeNull();
    });
  });
});

describe('CameraLiveView', () => {
  it('never requests pictures from the cloud or localhost in a browser', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    show();
    await settle();
    expect(screen.getByText('View on the facility computer')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Get ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('opens the existing setup on older Desktop versions and reports launch errors', async () => {
    installDesktop(false);
    openSetup.mockRejectedValueOnce(new Error('Unavailable'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Open camera setup' }));
    await settle();
    expect(openSetup).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not open camera setup');
  });

  it('does not offer camera setup controls to staff', () => {
    installDesktop(false);
    show(false);
    expect(screen.queryByRole('button', { name: 'Open camera setup' })).toBeNull();
    expect(screen.getByText('Ask an admin to open camera setup.')).toBeVisible();
  });

  it('labels only a decoded fresh picture live and supports enlargement', async () => {
    installDesktop();
    getFrame.mockImplementation(() => Promise.resolve(freshFrame()));
    show();
    await settle();
    expect(screen.queryByText('Live', { exact: true })).toBeNull();
    expect(screen.getByRole('img').parentElement).toHaveClass('ph-no-capture', 'sentry-block');
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByText('Live', { exact: true })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge Pantry live view' }));
    expect(screen.getByRole('dialog', { name: 'Pantry · Live view' })).toBeVisible();
    expect(screen.getAllByRole('img')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps a compact room thumbnail visible and opens it in a larger dialog', async () => {
    installDesktop();
    getFrame.mockImplementation(() => Promise.resolve(freshFrame()));
    const view = render(
      <CameraLiveView cameraId="cam-1" label="Pantry" canManage variant="thumbnail" />,
    );
    await settle();
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByRole('region', { name: 'Pantry live view' })).toHaveClass('is-thumbnail');
    expect(screen.getByText('Live', { exact: true })).toHaveClass('pm-pill', 'is-pos');
    const thumbnail = screen.getByRole('button', { name: 'Enlarge Pantry live view' });
    fireEvent.click(thumbnail);
    expect(screen.getByRole('dialog', { name: 'Pantry · Live view' })).toBeVisible();
    expect(view.container.querySelector('.cam-live-card img')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(thumbnail).toHaveFocus();
  });

  it.each([
    {
      cameraId: 'other-camera',
      state: 'live',
      dataUrl: jpeg,
      capturedAt: new Date().toISOString(),
    },
    {
      cameraId: 'cam-1',
      state: 'live',
      dataUrl: 'https://example.com/camera.jpg',
      capturedAt: new Date().toISOString(),
    },
    { cameraId: 'cam-1', state: 'live', dataUrl: jpeg, capturedAt: '2000-01-01T00:00:00Z' },
  ] as CameraLiveFrame[])(
    'rejects a wrong camera, remote image, or stale picture: %j',
    async (frame) => {
      installDesktop();
      getFrame.mockResolvedValue(frame);
      show();
      await settle();
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.queryByText('Live', { exact: true })).toBeNull();
    },
  );

  it('removes the last picture when a request stalls, without overlapping requests', async () => {
    installDesktop();
    getFrame.mockResolvedValueOnce(freshFrame()).mockImplementation(
      () =>
        new Promise(() => {
          /* Simulate a native request that never settles. */
        }),
    );
    show();
    await settle();
    fireEvent.load(screen.getByRole('img'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    expect(getFrame).toHaveBeenCalledTimes(2);
  });

  it('keeps fresh pictures moving instead of waiting a second between updates', async () => {
    installDesktop();
    getFrame.mockImplementation(() => Promise.resolve(freshFrame()));
    show();
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(getFrame.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(getFrame.mock.calls.length).toBeLessThanOrEqual(5);
    expect(decodeFrame).toHaveBeenCalledTimes(getFrame.mock.calls.length);
  });

  it('waits for picture decoding without building up frame requests', async () => {
    installDesktop();
    let finishDecode!: () => void;
    decodeFrame.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDecode = resolve;
        }),
    );
    getFrame.mockImplementation(() => Promise.resolve(freshFrame()));
    show();
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.queryByRole('img')).toBeNull();
    expect(getFrame).toHaveBeenCalledOnce();
    act(() => finishDecode());
    await settle();
    expect(screen.getByRole('img')).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(125);
    });
    expect(getFrame).toHaveBeenCalledTimes(2);
  });

  it('does not display a picture that became stale while decoding', async () => {
    installDesktop();
    let finishDecode!: () => void;
    decodeFrame.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDecode = resolve;
        }),
    );
    getFrame.mockResolvedValue(freshFrame());
    show();
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      finishDecode();
    });
    expect(decodeFrame).toHaveBeenCalledOnce();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Live view interrupted')).toBeVisible();
  });

  it('ignores a decoded picture after its workspace was reset', async () => {
    installDesktop();
    let finishDecode!: () => void;
    decodeFrame.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDecode = resolve;
        }),
    );
    getFrame
      .mockResolvedValueOnce(freshFrame())
      .mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    show();
    await settle();
    act(() => resetLiveView());
    act(() => finishDecode());
    await settle();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Live view unavailable here')).toBeVisible();
  });

  it('clears pictures and stops polling while hidden or unmounted', async () => {
    installDesktop();
    getFrame.mockImplementation(() => Promise.resolve(freshFrame()));
    const view = show();
    await settle();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.queryByRole('img')).toBeNull();
    expect(getFrame).toHaveBeenCalledOnce();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getFrame).toHaveBeenCalledTimes(2);
  });

  it('clears an old workspace picture immediately and ignores its pending frame after native reset', async () => {
    installDesktop();
    let finishOldRequest!: (frame: CameraLiveFrame) => void;
    getFrame
      .mockResolvedValueOnce(freshFrame())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOldRequest = resolve;
          }),
      )
      .mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
    const view = show();
    await settle();
    fireEvent.load(screen.getByRole('img'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    act(() => resetLiveView());
    expect(screen.queryByRole('img')).toBeNull();
    act(() => finishOldRequest(freshFrame()));
    await settle();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Live view unavailable here')).toBeVisible();

    view.unmount();
    expect(unsubscribeLiveReset).toHaveBeenCalledOnce();
  });
});

describe('CameraLiveView recovery (PM-644)', () => {
  const never = () => new Promise<CameraLiveFrame>(() => undefined);
  const fresh = () => Promise.resolve(freshFrame());
  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('keeps polling after a native frame read hangs, then shows the next fresh picture', async () => {
    installDesktop();
    getFrame.mockImplementationOnce(never).mockImplementation(fresh);
    show();
    await settle();
    await advance(8_000);
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    expect(getFrame).toHaveBeenCalledOnce();
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(2);
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByText('Live', { exact: true })).toBeVisible();
  });

  it('keeps polling after a picture decode hangs, releasing the abandoned picture', async () => {
    installDesktop();
    const pictures: { src: string }[] = [];
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = decodeFrame;
        constructor() {
          pictures.push(this);
        }
      },
    );
    decodeFrame.mockImplementationOnce(() => new Promise<void>(() => undefined));
    getFrame.mockImplementation(fresh);
    show();
    await settle();
    await advance(8_000);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    expect(pictures[0]?.src).toBe('');
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toBeVisible();
  });

  it('never lets a late reply from an abandoned request replace a newer picture', async () => {
    installDesktop();
    let finishLate!: (frame: CameraLiveFrame) => void;
    getFrame
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLate = resolve;
          }),
      )
      .mockImplementation(fresh);
    show();
    await settle();
    await advance(9_000);
    expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
    const calls = getFrame.mock.calls.length;
    act(() =>
      finishLate({
        cameraId: 'cam-1',
        state: 'live',
        dataUrl: 'data:image/jpeg;base64,/9j/BB==',
        capturedAt: new Date().toISOString(),
      }),
    );
    await settle();
    expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
    // The abandoned reply schedules nothing: polling stays one request at a time.
    expect(getFrame).toHaveBeenCalledTimes(calls);
  });

  it('retries one request at a time through repeated failures and recovers when frames return', async () => {
    installDesktop();
    getFrame
      .mockImplementationOnce(never)
      .mockRejectedValueOnce(new Error('IPC failed'))
      .mockResolvedValueOnce({ cameraId: 'cam-1', state: 'offline' })
      .mockImplementationOnce(never)
      .mockImplementation(fresh);
    show();
    await settle();
    await advance(8_000);
    expect(getFrame).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(2);
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(3);
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(4);
    await advance(7_999);
    expect(getFrame).toHaveBeenCalledTimes(4);
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    await advance(1_001);
    expect(getFrame).toHaveBeenCalledTimes(5);
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByText('Live', { exact: true })).toBeVisible();
  });

  it('requests a new picture at once when Try again is pressed after a hang', async () => {
    installDesktop();
    getFrame.mockImplementationOnce(never).mockImplementation(fresh);
    show();
    await settle();
    await advance(8_000);
    expect(getFrame).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toBeVisible();
  });

  it('requests a new picture when the window becomes visible after a hang', async () => {
    installDesktop();
    getFrame.mockImplementationOnce(never).mockImplementation(fresh);
    show();
    await settle();
    await advance(8_000);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toBeVisible();
  });

  it('waits through a suspended runtime and shows the restarted runtime’s pictures', async () => {
    installDesktop();
    getFrame
      .mockResolvedValueOnce(freshFrame())
      .mockImplementationOnce(never)
      .mockResolvedValueOnce({ cameraId: 'cam-1', state: 'unavailable' })
      .mockResolvedValueOnce({ cameraId: 'cam-1', state: 'unavailable' })
      .mockImplementation(fresh);
    show();
    await settle();
    fireEvent.load(screen.getByRole('img'));
    await advance(125);
    // The computer sleeps: Desktop revokes the session while a read is in flight.
    act(() => resetLiveView());
    expect(screen.queryByRole('img')).toBeNull();
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(3);
    await advance(1_000);
    expect(getFrame).toHaveBeenCalledTimes(4);
    // The restarted runtime reports a new generation, which resets the view again.
    act(() => resetLiveView());
    await settle();
    expect(getFrame).toHaveBeenCalledTimes(5);
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByText('Live', { exact: true })).toBeVisible();
  });

  describe('a request it gave up on changes nothing', () => {
    const olderJpeg = 'data:image/jpeg;base64,/9j/BB==';
    const liveFrame = (dataUrl: string): CameraLiveFrame => ({
      cameraId: 'cam-1',
      state: 'live',
      dataUrl,
      capturedAt: new Date().toISOString(),
    });
    function controlled<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      return { promise, resolve, reject };
    }

    it('ignores a late reply that lands before the next attempt', async () => {
      installDesktop();
      const late = controlled<CameraLiveFrame>();
      getFrame.mockImplementationOnce(() => late.promise).mockImplementation(fresh);
      show();
      await settle();
      await advance(8_000);
      act(() => late.resolve(liveFrame(olderJpeg)));
      await settle();
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.getByText('Live view interrupted')).toBeVisible();
      expect(getFrame).toHaveBeenCalledOnce();
      await advance(1_000);
      expect(getFrame).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
    });

    it('keeps the replacement’s deadline and never overlaps it when a late reply lands', async () => {
      installDesktop();
      const late = controlled<CameraLiveFrame>();
      getFrame
        .mockImplementationOnce(() => late.promise)
        .mockImplementationOnce(never)
        .mockImplementation(fresh);
      show();
      await settle();
      // The first request is abandoned at 8 s; its replacement starts at 9 s and hangs.
      await advance(9_000);
      expect(getFrame).toHaveBeenCalledTimes(2);
      act(() => late.resolve(liveFrame(olderJpeg)));
      await settle();
      await advance(7_999);
      expect(getFrame).toHaveBeenCalledTimes(2);
      // The replacement's own deadline (17 s) still abandons it, and polling goes on.
      await advance(1_001);
      expect(getFrame).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
    });

    it('never lets a late rejection clear the newer picture', async () => {
      installDesktop();
      const late = controlled<CameraLiveFrame>();
      getFrame.mockImplementationOnce(() => late.promise).mockImplementation(fresh);
      show();
      await settle();
      await advance(9_000);
      fireEvent.load(screen.getByRole('img'));
      act(() => late.reject(new Error('IPC failed late')));
      await settle();
      expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
      expect(screen.getByText('Live', { exact: true })).toBeVisible();
    });

    it('never lets a late decode clear or replace the newer picture', async () => {
      installDesktop();
      const lateDecode = controlled<void>();
      decodeFrame.mockImplementationOnce(() => lateDecode.promise);
      getFrame
        .mockImplementationOnce(() => Promise.resolve(liveFrame(olderJpeg)))
        .mockImplementation(fresh);
      show();
      await settle();
      await advance(9_000);
      fireEvent.load(screen.getByRole('img'));
      act(() => lateDecode.resolve());
      await settle();
      expect(screen.getByRole('img')).toHaveAttribute('src', jpeg);
      expect(screen.getByText('Live', { exact: true })).toBeVisible();
    });
  });
});

describe('Home add-camera control', () => {
  it('opens existing camera setup for managers', () => {
    render(
      <CameraLiveView
        cameraId="cam-1"
        label="Pantry"
        canManage
        showAddCamera
        variant="thumbnail"
      />,
    );
    expect(screen.getByRole('link', { name: 'Add camera' })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
  });
  it('keeps the add-camera control hidden for staff', () => {
    render(
      <CameraLiveView
        cameraId="cam-1"
        label="Pantry"
        canManage={false}
        showAddCamera
        variant="thumbnail"
      />,
    );
    expect(screen.queryByRole('link', { name: 'Add camera' })).toBeNull();
  });
});

describe('camera workspace watched-area editing', () => {
  const editHref = '/camera/connect?edit_camera=cam-1';
  it.each(['paused', 'browser', 'older desktop'] as const)(
    'keeps setup editing available for %s without starting monitoring',
    async (mode) => {
      if (mode !== 'browser') installDesktop(mode !== 'older desktop');
      getFrame.mockResolvedValue({ cameraId: 'cam-1', state: 'unavailable' });
      const fetcher = vi.spyOn(globalThis, 'fetch');
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <ConfirmDialogProvider>
              <CameraLiveView
                cameraId="cam-1"
                label="Pantry"
                canManage
                paused={mode === 'paused'}
                editAreaHref={editHref}
              />
            </ConfirmDialogProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
      await settle();
      expect(screen.getByRole('link', { name: 'Edit watched area' })).toHaveAttribute(
        'href',
        editHref,
      );
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('excludes the frozen frame from analytics inline and enlarged', async () => {
    installDesktop();
    getFrame.mockResolvedValue(freshFrame());
    render(<CameraLiveView cameraId="cam-1" label="Pantry" canManage editAreaHref={editHref} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Edit watched area' }));
    const frozen = screen.getByRole('img', { name: 'Draw the shelf area to watch' });
    expect(frozen.closest('.cam-area-editor')).toHaveClass('ph-no-capture', 'sentry-block');
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge Pantry live view' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('img').closest('.cam-area-editor')).toHaveClass(
      'ph-no-capture',
      'sentry-block',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('img', { name: 'Draw the shelf area to watch' })).toBeNull();
  });
});
