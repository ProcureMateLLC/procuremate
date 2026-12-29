import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ReactNode } from 'react';
import type { CameraHelperStatus, ElectronAPI } from '@/lib/platform';
import type { CameraLiveActivity, LiveActivityEvent } from '@/lib/cameras/live-activity';
import {
  CameraLiveActivityPill,
  CameraLiveActivityProvider,
  useCameraLiveActivity,
} from '../camera-live-activity';
import { CameraLiveView } from '../camera-live-view';

const org = '00000000-0000-4000-8000-000000000001';
const camera1 = '00000000-0000-4000-8000-000000000011';
const camera2 = '00000000-0000-4000-8000-000000000012';
const fetchMock = vi.fn<typeof fetch>();
let hasFocus: MockInstance<() => boolean>;
const clients: QueryClient[] = [];
let reset: () => void;
let statusUpdate: (status: CameraHelperStatus) => void;
const unsubscribeStatus = vi.fn();
const unsubscribeReset = vi.fn();
let reportWindow: ((shown: boolean) => void) | undefined;
const unsubscribeWindow = vi.fn();
const runtime = (): CameraHelperStatus => ({
  phase: 'running',
  version: '0.3.10',
  paired: true,
  discoveredCameraCount: 2,
  configuredCameraCount: 2,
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
  updatedAt: new Date().toISOString(),
  diagnostics: {
    cameras: [camera1, camera2].map((cameraId) => ({
      cameraId,
      state: 'live',
      frameAgeSeconds: 0,
      decodedFrames: 100,
      captureFailures: 0,
    })),
    frames: null,
    events: null,
    resultCount: 1,
    lastResultSeconds: 1,
    p95ResultSeconds: 1,
    maxResultSeconds: 1,
    warning: null,
  },
});
const event = (overrides: Partial<LiveActivityEvent> = {}): LiveActivityEvent => ({
  id: 'pending-1',
  resultId: 'result-1',
  capturedAt: new Date().toISOString(),
  at: new Date().toISOString(),
  productName: 'Listerine',
  quantity: -2,
  state: 'pending',
  ...overrides,
});
const data = (events: LiveActivityEvent[] = [event()]): CameraLiveActivity => ({
  organizationId: org,
  observedAt: new Date().toISOString(),
  cameras: [
    { cameraId: camera1, state: 'watching', events },
    { cameraId: camera2, state: 'watching', events: [] },
  ],
});
const response = (payload = data()) =>
  new Response(JSON.stringify({ ok: true, data: payload }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
/** `reportsWindow`: a Desktop (1.1.68+) that says when its window is minimized or hidden. */
function desktop({ reportsWindow = false } = {}) {
  const api = {
    ...(reportsWindow
      ? {
          onWindowVisibility: vi.fn<NonNullable<ElectronAPI['onWindowVisibility']>>((callback) => {
            reportWindow = callback;
            return unsubscribeWindow;
          }),
        }
      : {}),
    platform: 'darwin',
    getAppVersion: vi.fn(),
    getCameraStatus: vi.fn<ElectronAPI['getCameraStatus']>().mockResolvedValue(runtime()),
    restartCameraHelper: vi.fn(),
    switchCameraWorkspace: vi.fn(),
    openCameraSetup: vi.fn(),
    onCameraUpdate: vi.fn<ElectronAPI['onCameraUpdate']>((callback) => {
      statusUpdate = callback;
      return unsubscribeStatus;
    }),
    openExternal: vi.fn(),
    getOpenAtLogin: vi.fn(),
    setOpenAtLogin: vi.fn(),
    getCameraLiveFrame: vi.fn<NonNullable<ElectronAPI['getCameraLiveFrame']>>((cameraId) =>
      Promise.resolve({
        cameraId,
        state: 'live' as const,
        capturedAt: new Date().toISOString(),
        dataUrl: 'data:image/jpeg;base64,/9j/AA==',
      }),
    ),
    onCameraLiveReset: vi.fn<NonNullable<ElectronAPI['onCameraLiveReset']>>((callback) => {
      reset = callback;
      return unsubscribeReset;
    }),
  } satisfies ElectronAPI;
  window.electronAPI = api;
  return api;
}
function Probe({ id, view = 'live' }: { id: string; view?: string }) {
  return (
    <section aria-label={id}>
      <CameraLiveActivityPill activity={useCameraLiveActivity(id, view)} />
    </section>
  );
}
const probes = (
  <>
    <Probe id={camera1} />
    <Probe id={camera2} />
  </>
);
function harness(
  children: ReactNode = probes,
  sharedRuntime?: CameraHelperStatus | null,
  cameraIds = [camera1, camera2],
) {
  const client = new QueryClient();
  clients.push(client);
  const tree = (organizationId = org, ids = cameraIds) => (
    <QueryClientProvider client={client}>
      <CameraLiveActivityProvider
        organizationId={organizationId}
        cameraIds={ids}
        runtime={sharedRuntime}
      >
        {children}
      </CameraLiveActivityProvider>
    </QueryClientProvider>
  );
  return { ...render(tree()), tree, client };
}
async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
function hidden(value: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value });
  fireEvent(document, new Event('visibilitychange'));
}
function requestedIds(input: RequestInfo | URL | undefined) {
  if (typeof input !== 'string') throw new Error('Expected an application-relative metadata URL');
  return new URL(input, 'https://example.test').searchParams.getAll('cameraId');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-11T04:00:00Z'));
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(response()));
  unsubscribeStatus.mockClear();
  unsubscribeReset.mockClear();
  reportWindow = undefined;
  unsubscribeWindow.mockClear();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  // The person is looking at this window unless a test says otherwise.
  hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  delete window.electronAPI;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('live activity lifecycle', () => {
  it('makes one text-only batch for a group, keeps each label on its camera, and polls every three seconds while a camera is watching', async () => {
    const api = desktop();
    harness();
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `/api/cameras/live-activity?cameraId=${camera1}&cameraId=${camera2}`,
    );
    expect(
      screen.getByLabelText('Listerine · Taken −2 · Pending review').parentElement,
    ).toHaveAttribute('aria-label', camera1);
    expect(screen.getByText('Model watching').parentElement).toHaveAttribute('aria-label', camera2);
    expect(api.getCameraLiveFrame).not.toHaveBeenCalled();
    await settle(2_999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await settle(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops reading while Desktop says its window is minimized or in the tray, and reads at once when it is back', async () => {
    desktop({ reportsWindow: true });
    harness();
    await settle();
    // Nothing is read before Desktop says whether the window is on screen.
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => reportWindow?.(true));
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    // The page still reads as visible to the browser, but the window is minimized.
    act(() => reportWindow?.(false));
    await settle(60_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    act(() => reportWindow?.(true));
    // Desktop republishes its runtime status every 5 s throughout.
    act(() => statusUpdate(runtime()));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Current again; the reading it already showed is not replayed.
    expect(screen.getAllByText('Model watching')).toHaveLength(2);
    await settle(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('makes no read while a window that started in the tray stays there, and aborts one in flight', async () => {
    desktop({ reportsWindow: true });
    const view = harness();
    act(() => reportWindow?.(false));
    await settle(120_000);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    act(() => reportWindow?.(true));
    await settle();
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    act(() => reportWindow?.(false));
    await settle();
    expect(signal?.aborted).toBe(true);
    view.unmount();
    expect(unsubscribeWindow).toHaveBeenCalledOnce();
  });

  it('reads at the old pace while the window is unfocused, as an older Desktop does in the tray', async () => {
    hasFocus.mockReturnValue(false);
    desktop();
    harness();
    await settle();
    await settle(4_999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await settle(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Focus brings the fast pace back.
    hasFocus.mockReturnValue(true);
    fireEvent(window, new Event('focus'));
    await settle(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('polls every five seconds while no camera is watching', async () => {
    desktop();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        response({
          ...data([]),
          cameras: [camera1, camera2].map((cameraId) => ({
            cameraId,
            state: 'paused' as const,
            events: [],
          })),
        }),
      ),
    );
    harness();
    await settle();
    await settle(4_999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await settle(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps groups larger than the API limit in one query with sequential bounded requests', async () => {
    desktop();
    const ids = Array.from(
      { length: 33 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 11).padStart(12, '0')}`,
    );
    let complete!: (value: Response) => void;
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      )
      .mockImplementation((url) =>
        Promise.resolve(
          response({
            ...data([]),
            cameras: requestedIds(url).map((cameraId) => ({
              cameraId,
              state: 'watching',
              events: [],
            })),
          }),
        ),
      );
    harness(probes, runtime(), ids);
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    const firstIds = requestedIds(fetchMock.mock.calls[0]?.[0]);
    expect(firstIds).toHaveLength(32);
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
    act(() =>
      complete(
        response({
          ...data([]),
          cameras: firstIds.map((cameraId) => ({ cameraId, state: 'watching', events: [] })),
        }),
      ),
    );
    await settle(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestedIds(fetchMock.mock.calls[1]?.[0])).toEqual([ids[32]]);
    expect(screen.getAllByText('Model watching')).toHaveLength(2);
  });

  it('makes no activity requests in a browser, and reuses supplied runtime without a second subscription', async () => {
    const browser = harness();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    browser.unmount();
    const api = desktop();
    harness(probes, runtime());
    await settle();
    expect(api.onCameraUpdate).not.toHaveBeenCalled();
    expect(api.getCameraStatus).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Listerine · Taken −2 · Pending review')).toBeVisible();
  });

  it('does not overlap a slow request; hides old positives after fifteen seconds and aborts on hide/unmount', async () => {
    desktop();
    fetchMock
      .mockResolvedValueOnce(response())
      .mockImplementation(() => new Promise(() => undefined));
    const view = harness();
    await settle();
    await settle(16_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Model watching')).toBeNull();
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
    const signal = fetchMock.mock.calls[1]?.[1]?.signal;
    hidden(true);
    await settle();
    expect(signal?.aborted).toBe(true);
    await settle(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    hidden(false);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const activeSignal = fetchMock.mock.calls[2]?.[1]?.signal;
    view.unmount();
    expect(activeSignal?.aborted).toBe(true);
    expect(unsubscribeStatus).toHaveBeenCalledOnce();
    expect(unsubscribeReset).toHaveBeenCalledOnce();
  });

  it.each(['foreign-org', 'foreign-camera', 'stale', 'failed'] as const)(
    'does not call missing or invalid metadata Model watching: %s',
    async (kind) => {
      desktop();
      const payload = data();
      if (kind === 'foreign-org') payload.organizationId = '00000000-0000-4000-8000-000000000099';
      if (kind === 'foreign-camera')
        payload.cameras[0]!.cameraId = '00000000-0000-4000-8000-000000000099';
      if (kind === 'stale') payload.observedAt = new Date(Date.now() - 20_000).toISOString();
      fetchMock.mockResolvedValue(
        kind === 'failed' ? new Response('', { status: 503 }) : response(payload),
      );
      harness();
      await settle();
      expect(screen.getAllByText('Not processing')).toHaveLength(2);
      expect(screen.queryByLabelText(/Pending review|Model watching/)).toBeNull();
    },
  );

  it('shows paused/unknown readiness explicitly instead of a positive processing label', async () => {
    desktop();
    harness(
      <>
        <Probe id={camera1} view="hidden" />
        <Probe id={camera2} view="offline" />
      </>,
      null,
    );
    await settle();
    expect(screen.getByText('Paused')).toBeVisible();
    // An interrupted picture alone is not evidence that the camera is offline.
    expect(screen.getByText('Not processing')).toBeVisible();
    expect(screen.queryByLabelText(/Pending review|Model watching/)).toBeNull();
  });

  it('refetches on reconnect and clears the unavailable state only after valid fresh metadata', async () => {
    desktop();
    harness();
    await settle();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));
    await settle();
    expect(screen.queryByLabelText(/Pending review|Model watching/)).toBeNull();
    await settle(1_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    let complete!: (value: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    fireEvent(window, new Event('online'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
    act(() => complete(response(data([]))));
    await settle(1);
    expect(screen.getAllByText('Model watching')).toHaveLength(2);
  });

  it('rejects a local login refusal even when its last diagnostic frame was live', async () => {
    desktop();
    const status = runtime();
    status.diagnostics!.cameras[0]!.loginNeeded = true;
    harness(probes, status);
    await settle();
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
    expect(screen.getByText('Not processing').parentElement).toHaveAttribute('aria-label', camera1);
  });

  it('keeps long and unknown product text readable without fabricating a direction or quantity', async () => {
    desktop();
    const label = 'Extra long product label '.repeat(5).slice(0, 120);
    const payload = data([event({ productName: label })]);
    payload.cameras[1]!.events = [event({ id: 'unknown', productName: null, quantity: null })];
    fetchMock.mockResolvedValue(response(payload));
    harness();
    await settle();
    expect(screen.getByLabelText(`${label} · Taken −2 · Pending review`)).toHaveClass(
      'cam-live-activity',
    );
    expect(screen.getByLabelText('Movement detected · Pending review')).toBeVisible();
    expect(screen.queryByLabelText(/Movement detected.*[+−]/)).toBeNull();
  });

  it('shows a named unchecked observation without a guessed quantity or direction', async () => {
    desktop();
    fetchMock.mockResolvedValue(response(data([event({ quantity: null })])));
    harness();
    await settle();
    expect(screen.getByLabelText('Listerine · Pending review')).toBeVisible();
    expect(screen.queryByLabelText(/Listerine.*(?:Taken|Returned|[+−])/)).toBeNull();
  });

  it('does not let a late initial runtime read overwrite a newer failure event', async () => {
    const api = desktop();
    let complete!: (status: CameraHelperStatus) => void;
    api.getCameraStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    harness();
    await settle();
    act(() => statusUpdate({ ...runtime(), monitoringFault: 'plan_denied' }));
    act(() => complete(runtime()));
    await settle();
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
  });

  it('shows the newest event at once, passes over older ones, and does not reflash repeated poll data', async () => {
    desktop();
    const events = [event(), event({ id: 'confirmed-1', quantity: 1, state: 'confirmed' })];
    fetchMock.mockImplementation(() => Promise.resolve(response(data(events))));
    harness();
    await settle();
    expect(screen.getByLabelText('Listerine · Returned +1 · Confirmed')).toBeVisible();
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
    // Desktop republishes its status every 5 s while video arrives.
    act(() => statusUpdate(runtime()));
    await settle(10_000);
    act(() => statusUpdate(runtime()));
    expect(screen.getAllByText('Model watching')).toHaveLength(2);
    await settle(5_000);
    expect(screen.queryByLabelText(/Pending review|Confirmed/)).toBeNull();
  });

  it('shows a new take on the next read, even while an earlier one is on screen', async () => {
    desktop();
    harness();
    await settle();
    expect(screen.getByLabelText('Listerine · Taken −2 · Pending review')).toBeVisible();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        response(
          data([
            event(),
            event({ id: 'pending-2', resultId: 'result-2', productName: 'Soap', quantity: -1 }),
          ]),
        ),
      ),
    );
    await settle(3_100);
    expect(screen.getByLabelText('Soap · Taken −1 · Pending review')).toBeVisible();
    expect(screen.queryByLabelText(/Listerine/)).toBeNull();
  });

  it('shows every product one reading named, together', async () => {
    desktop();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        response(
          data([
            event({ id: 'result-1:pending:0', productName: 'Soap', quantity: -1 }),
            event({ id: 'result-1:pending:1', quantity: -2 }),
          ]),
        ),
      ),
    );
    harness();
    await settle();
    expect(screen.getByLabelText('Soap −1, Listerine −2 · Pending review')).toBeVisible();
  });

  it('keeps the last answer when the request budget runs out for a moment', async () => {
    desktop();
    harness();
    await settle();
    fetchMock.mockResolvedValue(new Response('', { status: 429 }));
    await settle(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Listerine · Taken −2 · Pending review')).toBeVisible();
    expect(screen.queryByText('Not processing')).toBeNull();
    // It still goes stale like any other old answer.
    act(() => statusUpdate(runtime()));
    await settle(14_000);
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
  });

  it('does not replay what it already showed when the page comes back', async () => {
    desktop();
    harness();
    await settle();
    expect(screen.getByLabelText('Listerine · Taken −2 · Pending review')).toBeVisible();
    act(() => statusUpdate(runtime()));
    await settle(10_000);
    act(() => statusUpdate(runtime()));
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
    hidden(true);
    await settle();
    hidden(false);
    await settle();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(screen.getAllByText('Model watching')).toHaveLength(2);
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
  });

  it('reads the feed again at once when the bell’s camera review notice changes', async () => {
    desktop();
    const { client } = harness();
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    const notice = (id: string, kind = 'needs_review') => ({
      id,
      kind,
      title: 'One camera change waiting',
      href: '/inventory/review',
      createdAt: new Date().toISOString(),
      readAt: null,
    });
    // Past the echo window of the feed's own answer, and before the next poll.
    await settle(2_100);
    expect(fetchMock).toHaveBeenCalledOnce();
    act(() => {
      client.setQueryData(['notifications', 'org'], [notice('n1')]);
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The same notice again, or another kind of row, is not news for the camera.
    act(() => {
      client.setQueryData(['notifications', 'org'], [notice('n1'), notice('l1', 'low_stock')]);
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks the bell to read again when the feed sees a reading it has not', async () => {
    desktop();
    const { client } = harness();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await settle();
    const bellReads = () =>
      invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === 'notifications')
        .length;
    expect(bellReads()).toBe(0);
    await settle(3_100);
    expect(bellReads()).toBe(0);
    fetchMock.mockImplementation(() =>
      Promise.resolve(response(data([event(), event({ id: 'pending-2', resultId: 'result-2' })]))),
    );
    await settle(3_100);
    expect(bellReads()).toBe(1);
    // The bell's answer to that ask is its echo: it does not read the feed again.
    const feedReads = fetchMock.mock.calls.length;
    act(() => {
      client.setQueryData(
        ['notifications', 'org'],
        [
          {
            id: 'n2',
            kind: 'needs_review',
            title: '2 camera changes waiting',
            href: '/inventory/review',
            createdAt: new Date().toISOString(),
            readAt: null,
          },
        ],
      );
    });
    await settle();
    expect(fetchMock.mock.calls.length).toBe(feedReads);
  });

  it('replaces pending with confirmed and then undone without representing undo as a return', async () => {
    desktop();
    harness();
    await settle();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        response(data([event({ id: 'confirmed-1', quantity: -1, state: 'confirmed' })])),
      ),
    );
    await settle(5_001);
    expect(screen.getByLabelText('Listerine · Taken −1 · Confirmed')).toBeVisible();
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
    fetchMock.mockImplementation(() =>
      Promise.resolve(response(data([event({ id: 'undone-1', quantity: null, state: 'undone' })]))),
    );
    await settle(5_001);
    expect(screen.getByLabelText('Listerine · Stock change undone')).toBeVisible();
    expect(screen.queryByLabelText(/Taken|Returned|Confirmed/)).toBeNull();
  });

  it('clears old scope immediately, aborts old metadata and ignores its late resolution after reset', async () => {
    desktop();
    let complete!: (value: Response) => void;
    fetchMock
      .mockResolvedValueOnce(response())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      )
      .mockResolvedValue(new Response('', { status: 503 }));
    harness();
    await settle();
    await settle(5_000);
    const signal = fetchMock.mock.calls[1]?.[1]?.signal;
    act(() => reset());
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByLabelText(/Pending review/)).toBeNull();
    act(() => complete(response()));
    await settle();
    expect(screen.getAllByText('Not processing')).toHaveLength(2);
  });

  it('renders the same event in the existing expanded viewer without starting another query or reader', async () => {
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = () => Promise.resolve();
      },
    );
    const api = desktop();
    harness(
      <CameraLiveView cameraId={camera1} label="Pantry" canManage variant="thumbnail" />,
      runtime(),
    );
    await settle();
    fireEvent.load(screen.getByRole('img'));
    await settle();
    expect(screen.getByLabelText('Listerine · Taken −2 · Pending review')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge Pantry live view' }));
    expect(screen.getAllByLabelText('Listerine · Taken −2 · Pending review')).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(api.getCameraLiveFrame).toHaveBeenCalledOnce();
  });
});

describe('telling a live-view fault from a camera or model fault (PM-644)', () => {
  function tile(status: CameraHelperStatus, frame: 'offline' | 'unavailable') {
    const api = desktop();
    api.getCameraLiveFrame.mockResolvedValue({ cameraId: camera2, state: frame });
    harness(<CameraLiveView cameraId={camera2} label="Pantry" canManage />, status);
  }

  it('keeps the model watching when only the live picture is interrupted', async () => {
    tile(runtime(), 'offline');
    await settle();
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    expect(
      screen.getByText(
        'The camera is still sending video to this computer. The picture comes back on its own.',
      ),
    ).toBeVisible();
    expect(screen.getByText('Model watching')).toBeVisible();
    expect(screen.queryByText('Offline')).toBeNull();
  });

  it('names a stalled camera with the camera list’s wording, and never as watching', async () => {
    const status = runtime();
    status.diagnostics!.cameras[1]!.state = 'stalled';
    tile(status, 'offline');
    await settle();
    expect(screen.getAllByText('Video interrupted')).toHaveLength(2);
    expect(
      screen.getByText(
        'Check the camera’s power and network connection. ProcureMate reconnects automatically.',
      ),
    ).toBeVisible();
    expect(screen.queryByText('Live view interrupted')).toBeNull();
    expect(screen.queryByText(/Model watching/)).toBeNull();
  });

  it('keeps retrying a camera this computer monitors instead of sending people elsewhere', async () => {
    const status = runtime();
    // A restarting runtime keeps its last report; that is not proof of video now.
    status.phase = 'starting';
    tile(status, 'unavailable');
    await settle();
    expect(screen.queryByText('Live view unavailable here')).toBeNull();
    expect(screen.getByText('Live view interrupted')).toBeVisible();
    expect(
      screen.getByText(
        'Trying again automatically. If this lasts, check the camera’s power and connection.',
      ),
    ).toBeVisible();
    expect(screen.getByText('Not processing')).toBeVisible();
  });

  it('keeps a restarting runtime’s last video problem, as the camera list does', async () => {
    const status = runtime();
    status.phase = 'degraded';
    status.diagnostics!.cameras[1]!.state = 'stalled';
    tile(status, 'unavailable');
    await settle();
    expect(screen.getAllByText('Video interrupted')).toHaveLength(2);
    expect(screen.queryByText('Live view unavailable here')).toBeNull();
  });

  it('stops vouching for video once the runtime goes quiet', async () => {
    tile(runtime(), 'offline');
    await settle();
    expect(screen.getByText('Model watching')).toBeVisible();
    // No status for 15 s: Desktop republishes every 5 s while video is arriving.
    await settle(15_000);
    expect(screen.getByText('Not processing')).toBeVisible();
    expect(
      screen.getByText(
        'Trying again automatically. If this lasts, check the camera’s power and connection.',
      ),
    ).toBeVisible();
  });

  it('still points to the connected computer for a camera this one does not monitor', async () => {
    const status = runtime();
    status.diagnostics!.cameras.splice(1, 1);
    tile(status, 'unavailable');
    await settle();
    expect(screen.getByText('Live view unavailable here')).toBeVisible();
    expect(screen.getByText('Not processing')).toBeVisible();
  });
});
