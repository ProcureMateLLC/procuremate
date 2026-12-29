import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileCamera,
  type MobileCameraStatus,
  type MobileHelperState,
  type MobileHelperTone,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import { StyleSheet } from 'react-native';

import { loadLocations } from '../../../lib/api/locations';
import { locationsResponse } from '../../../test/tracking-fixtures';
import { assignCamera, loadCameraStatus } from '../../../lib/api/cameras';
import {
  getConnectivity,
  observeConnectivity,
  type Connectivity,
} from '../../../lib/device/network';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { getPalette } from '../../../theme/tokens';
import { CamerasScreen } from '../cameras-screen';
import { loadTimeline } from '../../../lib/api/timeline';

jest.mock('../../../lib/api/cameras', () => ({
  loadCameraStatus: jest.fn(),
  assignCamera: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../../lib/api/timeline', () => ({ loadTimeline: jest.fn() }));
jest.mock('../../../lib/device/network', () => ({
  getConnectivity: jest.fn(),
  observeConnectivity: jest.fn(),
}));

const loadCameraStatusMock = jest.mocked(loadCameraStatus);
const testQueryClients = new Set<QueryClient>();
let connectivityListener: ((connectivity: Connectivity) => void) | null = null;
const removeConnectivityListener = jest.fn();

function connectivity(status: Connectivity['status']): Connectivity {
  return { status, connectionType: status === 'online' ? 'wifi' : 'unknown' };
}

async function reportConnectivity(status: Connectivity['status']): Promise<void> {
  await act(async () => connectivityListener?.(connectivity(status)));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Maple Park', vertical: 'nursing_home' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-02T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const staffBootstrap = { ...bootstrap, role: 'staff' } as const satisfies MobileBootstrap;

/** The web card's words and tone per state — what the server sends, pinned here so the screen is proven to render them. */
const HELPER_COPY: Record<
  MobileHelperState,
  { tone: MobileHelperTone; label: string; title: string; description: string }
> = {
  not_installed: {
    tone: 'is-aqua',
    label: 'Not connected',
    title: 'Get ProcureMate Desktop',
    description:
      'Install it on one facility computer. Its built-in camera runtime watches only the shelf area you select and sends confirmed changes as proposed inventory updates for review.',
  },
  online: {
    tone: 'is-pos',
    label: 'Online',
    title: 'Camera runtime is online',
    description: '1 of 2 cameras is actively watching.',
  },
  offline: {
    tone: 'is-warn',
    label: 'Offline',
    title: 'Camera runtime is not reporting',
    description:
      'Turn on the facility computer and open the camera runtime. Monitoring resumes when it reconnects.',
  },
  update_required: {
    tone: 'is-warn',
    label: 'Update required',
    title: 'Update the camera runtime',
    description: 'Open the camera runtime and choose Update now to resume monitoring.',
  },
  revoked: {
    tone: 'is-warn',
    label: 'Reconnect',
    title: 'Camera runtime was disconnected',
    description: 'Reconnect this workspace from the facility computer to restart monitoring.',
  },
};

const supplyCamera: MobileCamera = {
  id: '66666666-6666-4666-8666-666666666666',
  label: 'Supply shelf',
  roomId: '44444444-4444-4444-8444-444444444444',
  roomName: 'Supply',
  state: 'monitoring',
  pill: { label: 'Watching · last event 2m ago', tone: 'is-pos' },
  lastSeenAt: new Date(Date.now() - 3 * 60_000).toISOString(),
  latestEventAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  pendingReviewCount: 2,
  unrecognizedCount: 0,
  lastError: null,
};

const hallCamera: MobileCamera = {
  id: '77777777-7777-4777-8777-777777777777',
  label: 'Back hall',
  roomId: null,
  roomName: null,
  state: 'error',
  pill: { label: 'Needs attention', tone: 'is-err' },
  lastSeenAt: null,
  latestEventAt: null,
  pendingReviewCount: 0,
  unrecognizedCount: 3,
  lastError: 'Stream could not be decoded',
};

function status(overrides: Partial<MobileCameraStatus> = {}): MobileCameraStatus {
  return {
    generatedAt: '2026-09-02T12:00:00.000Z',
    helper: {
      state: 'online',
      ...HELPER_COPY.online,
      version: '0.2.0',
      lastSeenAt: new Date(Date.now() - 30_000).toISOString(),
    },
    cameras: [supplyCamera, hallCamera],
    coverage: { watching: 1, attention: 1, total: 2 },
    totalPendingReviews: 2,
    inferenceDisabled: false,
    ...overrides,
  };
}

beforeEach(() => {
  loadCameraStatusMock.mockReset();
  jest.mocked(getConnectivity).mockReset().mockResolvedValue(connectivity('online'));
  removeConnectivityListener.mockReset();
  connectivityListener = null;
  jest
    .mocked(observeConnectivity)
    .mockReset()
    .mockImplementation((listener) => {
      connectivityListener = listener;
      return { remove: removeConnectivityListener };
    });
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('renders the runtime line, the coverage line and one row per camera from the server status', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  const onReviewPress = jest.fn();

  await renderScreen({ onReviewPress });

  expect(await screen.findByText('Watching 1 of 2')).toBeTruthy();
  expect(screen.getByText('Camera runtime is online')).toBeTruthy();
  expect(screen.getByText(/^Version 0\.2\.0 · Last connection/)).toBeTruthy();
  expect(screen.getByText('Supply shelf')).toBeTruthy();
  expect(screen.getByText('Supply')).toBeTruthy();
  expect(screen.getByText('Watching · last event 2m ago')).toBeTruthy();
  expect(screen.getByText('Last seen 3m ago')).toBeTruthy();
  expect(screen.getByText('Back hall')).toBeTruthy();
  expect(screen.getByText('No room yet')).toBeTruthy();
  expect(screen.getByText('Needs attention')).toBeTruthy();
  expect(screen.getByText('Never seen')).toBeTruthy();
  expect(screen.getByText('Stream could not be decoded')).toBeTruthy();
  expect(screen.getByText('3 changes matched nothing in this room')).toBeTruthy();
  // Only the camera with review work offers the button; it lands on the native queue.
  expect(screen.getAllByRole('button', { name: /to review$/ })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: '2 to review' }));
  expect(onReviewPress).toHaveBeenCalledTimes(1);
  expect(loadCameraStatusMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it.each(Object.keys(HELPER_COPY) as MobileHelperState[])(
  'says exactly what the web card says for a %s runtime',
  async (state) => {
    loadCameraStatusMock.mockResolvedValue(
      status({
        helper: { state, ...HELPER_COPY[state], version: null, lastSeenAt: null },
      }),
    );

    await renderScreen();

    expect(await screen.findByText(HELPER_COPY[state].title)).toBeTruthy();
    expect(screen.getByText(HELPER_COPY[state].description)).toBeTruthy();
    expect(screen.getByLabelText(HELPER_COPY[state].label)).toBeTruthy();
    expect(screen.getByText('Never connected')).toBeTruthy();
    expect(screen.queryByText(/^Version/)).toBeNull();
  },
);

it('rewards an empty location and offers a manager the web hand-off to add a camera', async () => {
  loadCameraStatusMock.mockResolvedValue(
    status({
      cameras: [],
      coverage: { watching: 0, attention: 0, total: 0 },
      totalPendingReviews: 0,
    }),
  );
  const onOpenWebHandoff = jest.fn<Promise<void>, ['camera']>(() => Promise.resolve());

  await renderScreen({ canUseWebHandoff: true, onOpenWebHandoff });

  expect(await screen.findByText('No cameras yet — shelf scans still work')).toBeTruthy();
  expect(screen.queryByText(/^Watching \d+ of/)).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Add or connect a camera on the web' }));
  await waitFor(() => expect(onOpenWebHandoff).toHaveBeenCalledWith('camera'));
});

it('keeps the manager hand-off at the bottom of a non-empty list and reports a failed open honestly', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  const onOpenWebHandoff = jest
    .fn<Promise<void>, ['camera']>()
    .mockRejectedValueOnce(new Error('No signed link for this workspace'))
    .mockResolvedValue(undefined);

  await renderScreen({ canUseWebHandoff: true, onOpenWebHandoff });

  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Add or connect a camera on the web' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/No signed link for this workspace/);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(onOpenWebHandoff).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it.each([
  ['staff with the capability', { bootstrap: staffBootstrap, canUseWebHandoff: true }],
  ['a manager without the capability', { bootstrap, canUseWebHandoff: false }],
])('never offers the web hand-off to %s', async (_label, props) => {
  loadCameraStatusMock.mockResolvedValue(
    status({
      cameras: [],
      coverage: { watching: 0, attention: 0, total: 0 },
      totalPendingReviews: 0,
    }),
  );

  await renderScreen({ ...props, onOpenWebHandoff: jest.fn() });

  expect(await screen.findByText('No cameras yet — shelf scans still work')).toBeTruthy();
  expect(screen.queryByText(/on the web/)).toBeNull();
});

it('re-reads the status on pull to refresh', async () => {
  loadCameraStatusMock.mockResolvedValue(status());

  await renderScreen();

  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
  const refreshControl = screen.getByTestId('cameras-screen').props.refreshControl as {
    props: { onRefresh: () => void };
  };
  await act(async () => {
    refreshControl.props.onRefresh();
  });
  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(2));
});

it('explains a failed first read and retries from the panel', async () => {
  loadCameraStatusMock
    .mockRejectedValueOnce(new Error('Camera status could not be loaded'))
    .mockResolvedValue(status());

  await renderScreen();

  expect(await screen.findByText('Cameras could not load')).toBeTruthy();
  expect(screen.getByText('Camera status could not be loaded')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
});

it('paints the runtime pill with the web card’s tone, so two runtimes online read as a warning', async () => {
  loadCameraStatusMock.mockResolvedValue(
    status({
      helper: {
        state: 'online',
        tone: 'is-warn',
        label: '2 online',
        title: '2 camera runtimes are online',
        description:
          'Keep inventory counting on one computer per camera. On another computer, choose View camera only in Camera setup. Disconnect runtimes you no longer use.',
        version: '0.2.0',
        lastSeenAt: null,
      },
    }),
  );

  await renderScreen();

  expect(await screen.findByText('2 camera runtimes are online')).toBeTruthy();
  const pill = screen.getByLabelText('2 online');
  const background = StyleSheet.flatten(pill.props.style).backgroundColor;
  expect([getPalette('light').lowSoft, getPalette('dark').lowSoft]).toContain(background);
  expect([getPalette('light').healthySoft, getPalette('dark').healthySoft]).not.toContain(
    background,
  );
});

it('shows no runtime line, but still the web hand-off, when the web hides its runtime card from this session', async () => {
  loadCameraStatusMock.mockResolvedValue(status({ helper: null }));
  const onOpenWebHandoff = jest.fn<Promise<void>, ['camera']>(() => Promise.resolve());

  await renderScreen({ canUseWebHandoff: true, onOpenWebHandoff });

  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  expect(screen.queryByText(/Camera runtime/)).toBeNull();
  expect(screen.queryByText(/ProcureMate Desktop/)).toBeNull();
  expect(screen.queryByText(/Never connected|Last connection/)).toBeNull();
  // The web's Add camera is there for this manager either way; its page says how to
  // ask ProcureMate to switch camera setup on, so the phone must not dead-end.
  expect(screen.getByRole('button', { name: 'Add or connect a camera on the web' })).toBeTruthy();
  // The cameras themselves are still every role's to see.
  expect(screen.getByText('Watching 1 of 2')).toBeTruthy();
  expect(screen.getByText('Back hall')).toBeTruthy();
});

it('does not promise a camera setup the web will not open for this session', async () => {
  loadCameraStatusMock.mockResolvedValue(status({ helper: null }));
  const onOpenWebHandoff = jest.fn<Promise<void>, ['camera']>(() => Promise.resolve());

  await renderScreen({ canUseWebHandoff: true, onOpenWebHandoff });
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Add camera' }));

  expect(screen.getByText('Camera setup isn’t switched on for you yet')).toBeTruthy();
  expect(screen.getByText(/support@procuremateai\.com/)).toBeTruthy();
  expect(screen.queryByText(/will find cameras/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check for connected cameras' })).toBeNull();
  // The web page the hand-off opens carries the same email as a link.
  expect(screen.getByRole('button', { name: 'Add or connect a camera on the web' })).toBeTruthy();
});

it('walks an enabled session through connecting at the facility', async () => {
  loadCameraStatusMock.mockResolvedValue(status());

  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Add camera' }));

  expect(screen.getByText('Connect at the facility')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Check for connected cameras' })).toBeTruthy();
  expect(screen.queryByText(/support@procuremateai\.com/)).toBeNull();
});

it('says analysis is switched off, in the web page’s words, before any camera reads as watching', async () => {
  loadCameraStatusMock.mockResolvedValue(status({ inferenceDisabled: true }));

  await renderScreen();

  const notice = await screen.findByRole('alert');
  expect(notice).toHaveTextContent(/Camera analysis is switched off/);
  expect(
    screen.getByText(
      'Camera analysis is switched off for this deployment, so nothing these cameras see is being recorded yet. Nothing on this screen can turn it on — ask ProcureMate.',
    ),
  ).toBeTruthy();
  expect(screen.getByText('Camera analysis is switched off')).toBeTruthy();
  expect(screen.getByText('Supply shelf')).toBeTruthy();
});

it.each(['list', 'detail'])(
  'marks loaded camera %s status as cached immediately when the phone goes offline',
  async (view) => {
    loadCameraStatusMock.mockResolvedValue(status());
    await renderScreen();
    expect(await screen.findByText('Supply shelf')).toBeTruthy();
    if (view === 'detail')
      await fireEvent.press(screen.getByRole('button', { name: 'Open Supply shelf' }));

    await reportConnectivity('offline');

    expect(screen.getByRole('alert')).toHaveTextContent(/You're offline/);
    expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
    expect(screen.getByText(supplyCamera.pill.label)).toBeTruthy();
    expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
  },
);

it('refetches on reconnect and keeps the cached notice until fresh camera data arrives', async () => {
  const refresh = deferred<MobileCameraStatus>();
  loadCameraStatusMock.mockResolvedValueOnce(status()).mockReturnValueOnce(refresh.promise);
  await renderScreen();
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Supply shelf' }));
  await reportConnectivity('offline');
  await reportConnectivity('online');
  await reportConnectivity('online');

  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
  expect(screen.queryByText("You're offline")).toBeNull();
  const fresh = { ...supplyCamera, pill: { ...supplyCamera.pill, label: 'Watching · refreshed' } };
  await act(async () => refresh.resolve(status({ cameras: [fresh] })));

  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getByText('Watching · refreshed')).toBeTruthy();
  expect(screen.getByRole('header', { name: 'Supply' })).toBeTruthy();
});

it('retains the cached warning after reconnect fails, then clears it only after a successful retry', async () => {
  const retry = deferred<MobileCameraStatus>();
  loadCameraStatusMock
    .mockResolvedValueOnce(status())
    .mockRejectedValueOnce(new Error('Camera status could not be loaded'))
    .mockReturnValueOnce(retry.promise);
  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await reportConnectivity('offline');
  await reportConnectivity('online');
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent(/Camera status could not be loaded/),
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
  await act(async () => retry.resolve(status()));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(3);
});

it('keeps the cached warning when another action updates the cache during reconnect', async () => {
  const refresh = deferred<MobileCameraStatus>();
  loadCameraStatusMock.mockResolvedValueOnce(status()).mockReturnValueOnce(refresh.promise);
  const { queryClient } = await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await reportConnectivity('offline');
  await reportConnectivity('online');
  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(2));

  await act(async () => {
    queryClient.setQueryData(
      mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'cameras',
      ),
      status(),
    );
  });
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);

  await act(async () => refresh.resolve(status()));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('explains an initial disconnect and refreshes when the phone reconnects', async () => {
  const initial = deferred<MobileCameraStatus>();
  const refresh = deferred<MobileCameraStatus>();
  loadCameraStatusMock.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);
  await renderScreen();
  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(1));
  await reportConnectivity('offline');
  expect(screen.getByText("You're offline")).toBeTruthy();
  expect(screen.getByText(/Connect to the internet/)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  await reportConnectivity('online');
  await act(async () => initial.resolve(status()));

  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Supply shelf')).toBeNull();
  await act(async () => refresh.resolve(status()));
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('ignores an initial connectivity read that arrives after a newer network event', async () => {
  const initial = deferred<Connectivity>();
  jest.mocked(getConnectivity).mockReturnValue(initial.promise);
  loadCameraStatusMock.mockResolvedValue(status());
  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await reportConnectivity('offline');
  await act(async () => initial.resolve(connectivity('online')));

  expect(screen.getByRole('alert')).toHaveTextContent(/You're offline/);
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
  await reportConnectivity('online');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(2);
});

it('does not treat a query started before the disconnect as proof of recovery', async () => {
  const pending = deferred<MobileCameraStatus>();
  const fresh = deferred<MobileCameraStatus>();
  loadCameraStatusMock
    .mockResolvedValueOnce(status())
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(fresh.promise);
  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  const refreshControl = screen.getByTestId('cameras-screen').props.refreshControl as {
    props: { onRefresh: () => void };
  };
  await act(async () => refreshControl.props.onRefresh());
  await reportConnectivity('offline');
  await reportConnectivity('unknown');
  await act(async () => pending.resolve(status()));
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);

  await reportConnectivity('online');
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
  await act(async () => fresh.resolve(status()));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(3);
});

it('waits until Cameras is visible to refresh after a hidden reconnect', async () => {
  const refresh = deferred<MobileCameraStatus>();
  loadCameraStatusMock.mockResolvedValueOnce(status()).mockReturnValueOnce(refresh.promise);
  const { rerender } = await renderScreen({ focused: false });
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await reportConnectivity('offline');
  await reportConnectivity('online');
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);

  await rerender(<CamerasScreen bootstrap={bootstrap} focused onReviewPress={jest.fn()} />);
  await waitFor(() => expect(loadCameraStatusMock).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
  await act(async () => refresh.resolve(status()));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('does not call unknown connectivity offline or use it alone to clear a cached warning', async () => {
  jest.mocked(getConnectivity).mockResolvedValue(connectivity('unknown'));
  loadCameraStatusMock.mockResolvedValue(status());
  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  await reportConnectivity('offline');
  await reportConnectivity('unknown');
  expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
  expect(screen.queryByText("You're offline")).toBeNull();
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('keeps a valid camera response usable if the initial connectivity read fails', async () => {
  jest.mocked(getConnectivity).mockRejectedValue(new Error('Network state unavailable'));
  loadCameraStatusMock.mockResolvedValue(status());
  await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  await reportConnectivity('offline');
  expect(screen.getByRole('alert')).toHaveTextContent(/You're offline/);
});

it('removes the network listener and ignores late reads and callbacks after unmount', async () => {
  const initial = deferred<Connectivity>();
  jest.mocked(getConnectivity).mockReturnValue(initial.promise);
  loadCameraStatusMock.mockResolvedValue(status());
  const { unmount } = await renderScreen();
  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  const listener = connectivityListener;
  await unmount();
  expect(removeConnectivityListener).toHaveBeenCalledTimes(1);
  await act(async () => {
    initial.resolve(connectivity('offline'));
    listener?.(connectivity('offline'));
    listener?.(connectivity('online'));
  });
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
});

it.each([
  ['server', new Error('Camera status could not be loaded')],
  ['offline', { kind: 'offline', message: 'No internet connection' }],
])(
  'qualifies last-reported camera status after a %s refetch failure while detail is open',
  async (_kind, failure) => {
    loadCameraStatusMock
      .mockResolvedValueOnce(status())
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(status());
    const { queryClient } = await renderScreen();
    await fireEvent.press(await screen.findByRole('button', { name: 'Open Supply shelf' }));
    expect(screen.getByText(supplyCamera.pill.label)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: mobileProductQueryKey(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'cameras',
        ),
        exact: true,
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/last reported camera status/i);
    expect(screen.getByRole('header', { name: 'Supply' })).toBeTruthy();
    expect(screen.getByText(supplyCamera.pill.label)).toBeTruthy();
    expect(loadCameraStatusMock).toHaveBeenCalledTimes(2);
    await fireEvent.press(screen.getByRole('button', { name: 'All cameras' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/last reported camera status/i);
    await fireEvent.press(screen.getByRole('button', { name: 'Open Supply shelf' }));

    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(loadCameraStatusMock).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('header', { name: 'Supply' })).toBeTruthy();
    expect(screen.getByText(supplyCamera.pill.label)).toBeTruthy();
    expect(screen.queryByText(/last reported camera status/i)).toBeNull();
  },
);

it('shows the analysis-disabled notice inside camera detail and after navigation', async () => {
  loadCameraStatusMock.mockResolvedValue(status({ inferenceDisabled: true }));
  await renderScreen();
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Supply shelf' }));

  expect(screen.getByRole('alert')).toHaveTextContent(/Camera analysis is switched off/);
  expect(screen.getByRole('alert')).toHaveTextContent(
    /nothing these cameras see is being recorded/,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Next camera' }));
  expect(screen.getByRole('header', { name: 'Back hall' })).toBeTruthy();
  expect(screen.getByRole('alert')).toHaveTextContent(/Camera analysis is switched off/);
  await fireEvent.press(screen.getByRole('button', { name: 'All cameras' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/Camera analysis is switched off/);
  expect(loadCameraStatusMock).toHaveBeenCalledTimes(1);
});

it('offers an explicit Back control', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  const onBack = jest.fn();

  await renderScreen({ onBack });

  expect(await screen.findByText('Supply shelf')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

async function renderScreen(
  overrides: Readonly<{
    bootstrap?: typeof bootstrap | typeof staffBootstrap;
    canUseWebHandoff?: boolean;
    focused?: boolean;
    onBack?: () => void;
    onOpenWebHandoff?: (destination: 'camera') => Promise<void>;
    onReviewPress?: () => void;
  }> = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <CamerasScreen
      bootstrap={overrides.bootstrap ?? bootstrap}
      canUseWebHandoff={overrides.canUseWebHandoff}
      focused={overrides.focused}
      onBack={overrides.onBack}
      onOpenWebHandoff={overrides.onOpenWebHandoff}
      onReviewPress={overrides.onReviewPress ?? jest.fn()}
    />,
    { wrapper: Wrapper },
  );
  return { ...view, queryClient };
}

it('opens a dedicated camera view and persists the chosen room without inventing live footage', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  jest.mocked(loadLocations).mockResolvedValue(locationsResponse);
  jest
    .mocked(assignCamera)
    .mockResolvedValue({ cameraId: hallCamera.id, roomId: supplyCamera.roomId! });
  await renderScreen();
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Back hall' }));
  expect(screen.queryByRole('button', { name: 'Open Supply shelf' })).toBeNull();
  expect(
    screen.getByText(/Review pictures are stored on the facility computer today/),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Place camera in a room' }));
  expect(screen.getByRole('button', { name: 'Save room' })).toBeDisabled();
  await fireEvent.press(await screen.findByRole('button', { name: 'Main Building · Supply' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save room' }));
  await waitFor(() =>
    expect(assignCamera).toHaveBeenCalledWith(hallCamera.id, supplyCamera.roomId),
  );
  expect(await screen.findByRole('button', { name: 'All cameras' })).toBeTruthy();
});

it('says why the server refused to place a retired browser camera', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  jest.mocked(loadLocations).mockResolvedValue(locationsResponse);
  const refusal =
    'Webcams and phones used as cameras in a web browser are no longer supported, so this camera can’t be placed in a room. Remove it from Cameras on the web.';
  jest
    .mocked(assignCamera)
    .mockRejectedValue({ kind: 'conflict', status: 409, message: refusal, code: 'camera_retired' });
  await renderScreen();
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Back hall' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Place camera in a room' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Main Building · Supply' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save room' }));

  expect(await screen.findByText(refusal)).toBeTruthy();
  expect(screen.getByText('Camera was not placed')).toBeTruthy();
});

it('opens scoped room activity from the handle and switches cameras using compact controls', async () => {
  loadCameraStatusMock.mockResolvedValue(status());
  jest.mocked(loadTimeline).mockResolvedValue({
    events: [],
    truncated: false,
    matchedRoom: null,
    matchedPerson: null,
    availableRooms: [],
    availablePeople: [],
  });
  await renderScreen();
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Supply shelf' }));
  expect(screen.getByRole('header', { name: 'Supply' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Previous camera' })).toBeDisabled();
  await fireEvent.press(screen.getByRole('button', { name: 'Show room activity' }));
  expect(await screen.findByText('No recent changes')).toBeTruthy();
  expect(loadTimeline).toHaveBeenCalledWith(
    { roomId: supplyCamera.roomId, days: 30 },
    expect.objectContaining({ signal: expect.anything() }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Next camera' }));
  expect(screen.getByRole('header', { name: 'Back hall' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Next camera' })).toBeDisabled();
  await fireEvent.press(screen.getByRole('button', { name: 'Show room activity' }));
  expect(screen.getByText('Choose a room first')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'All cameras' }));
  expect(await screen.findByRole('button', { name: 'Open Supply shelf' })).toBeTruthy();
});
