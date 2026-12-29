import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactModule from 'react';
import type * as ReactNativeModule from 'react-native';

import ScanRoute from '../../../../app/(tabs)/scan';
import { extractVideoFrames, removeCaptureFile } from '../../../lib/device/video-frames';

const mockRecordVideo = jest.fn();

let mockState:
  | Readonly<{ status: 'ready' | 'offline_cached'; bootstrap: MobileBootstrap }>
  | Readonly<{ status: 'signed_out' }>;

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockState }),
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../../../lib/device/video-frames', () => ({
  extractVideoFrames: jest.fn(),
  removeCaptureFile: jest.fn(),
}));
jest.mock('expo-camera', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const { View } = jest.requireActual<typeof ReactNativeModule>('react-native');
  return {
    CameraView: React.forwardRef(function MockCamera(
      props: Record<string, unknown>,
      ref: ReactModule.Ref<unknown>,
    ) {
      React.useImperativeHandle(ref, () => ({
        takePictureAsync: jest.fn(),
        recordAsync: mockRecordVideo,
        stopRecording: jest.fn(),
      }));
      return <View {...props} />;
    }),
  };
});

const mockGranted = { status: 'granted', canAskAgain: true, canOpenSettings: false } as const;

const mockTakePicture = jest.fn();
const mockCameraPermission = jest.fn();
const mockRequestCamera = jest.fn();
jest.mock('../../../lib/device/camera', () => ({
  captureCameraImage: (...args: unknown[]) => mockTakePicture(...args),
  getCameraPermission: () => mockCameraPermission(),
  requestCameraPermission: () => mockRequestCamera(),
  readBarcodeResult: (value: { data: string; type: string }) =>
    value.data.length === 0 ? undefined : value,
}));

const mockPickPhoto = jest.fn();
jest.mock('../../../lib/device/photo-library', () => ({
  getPhotoLibraryPermission: () => Promise.resolve(mockGranted),
  pickPhoto: () => mockPickPhoto(),
  requestPhotoLibraryPermission: () => Promise.resolve(mockGranted),
}));

const mockOpenSettings = jest.fn();
jest.mock('../../../lib/device/settings', () => ({
  openDeviceSettings: () => mockOpenSettings(),
}));

const mockAnalyze = jest.fn();
const mockLookup = jest.fn();
const mockCommit = jest.fn();
jest.mock('../../../lib/api/scan', () => ({
  analyzeScanUpload: (...args: unknown[]) => mockAnalyze(...args),
  commitScanCount: (...args: unknown[]) => mockCommit(...args),
  lookupBarcode: (...args: unknown[]) => mockLookup(...args),
}));

const mockCreateRoomItems = jest.fn();
const mockLoadItemDetail = jest.fn();
jest.mock('../../../lib/api/inventory', () => ({
  createRoomItems: (...args: unknown[]) => mockCreateRoomItems(...args),
  loadItemDetail: (...args: unknown[]) => mockLoadItemDetail(...args),
}));

const mockLoadLocations = jest.fn();
jest.mock('../../../lib/api/locations', () => ({ loadLocations: () => mockLoadLocations() }));

const mockQueue = {
  completeAnalysis: jest.fn(),
  confirmCount: jest.fn(),
  discard: jest.fn(),
  enqueue: jest.fn(),
  inspect: jest.fn(),
  recover: jest.fn(),
  retry: jest.fn(),
};
jest.mock('../../../lib/offline/runtime-capture-queue', () => ({
  getRuntimeCaptureQueue: () => mockQueue,
}));

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: true,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const ITEM_ID = '77777777-7777-4777-8777-777777777777';

const uploadedRecord = {
  attempts: 0,
  byteSize: 10,
  cleanupAttempts: 0,
  context: { kind: 'capture_analysis', roomId: 'room-1', source: 'camera' },
  createdAt: 0,
  fileName: 'capture.jpg',
  id: 'capture-1',
  idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg',
  mime: 'image/jpeg',
  nextRetryAt: null,
  organizationId: 'org-1',
  privateFilePath: '/captures/capture-1.jpg',
  remoteBucket: 'org-uploads',
  remoteKey: 'org-1/user-1/scans/shelf.jpg',
  status: 'uploaded_pending_analysis',
  userId: 'user-1',
};

const clients = new Set<QueryClient>();

async function renderScan() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: ReactModule.PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(<ScanRoute />, { wrapper: Wrapper });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRecordVideo.mockResolvedValue({ uri: 'file:///video.mp4' });
  jest.mocked(extractVideoFrames).mockResolvedValue([
    { uri: 'file:///frame-1.jpg', width: 100, height: 100, mimeType: 'image/jpeg' },
    { uri: 'file:///frame-2.jpg', width: 100, height: 100, mimeType: 'image/jpeg' },
  ]);
  mockQueue.confirmCount.mockImplementation(
    async (_scope: unknown, _id: unknown, confirmedCount: unknown) => ({
      ...uploadedRecord,
      confirmedCount,
    }),
  );
  mockState = { status: 'ready', bootstrap };
  mockCameraPermission.mockResolvedValue(mockGranted);
  mockRequestCamera.mockResolvedValue(mockGranted);
  mockQueue.inspect.mockResolvedValue([]);
  mockQueue.recover.mockResolvedValue(undefined);
  mockQueue.enqueue.mockResolvedValue({ ...uploadedRecord, status: 'pending', remoteKey: null });
  mockQueue.completeAnalysis.mockResolvedValue(true);
  mockTakePicture.mockResolvedValue({ uri: 'file:///capture.jpg', width: 10, height: 10 });
  mockLoadLocations.mockResolvedValue({
    buildings: [
      {
        id: 'building-1',
        name: 'North shelter',
        address: null,
        inventoryCount: 0,
        criticalCount: 0,
        moveCount: 0,
        lowCount: 0,
        attentionCount: 0,
        rooms: [
          {
            id: 'room-1',
            name: 'Main stockroom',
            buildingId: 'building-1',
            reservedKind: null,
            canCapture: true,
            cameraLive: false,
            inventoryCount: 0,
            criticalCount: 0,
            moveCount: 0,
            lowCount: 0,
            attentionCount: 0,
          },
        ],
      },
    ],
  });
});

afterEach(() => {
  jest.useRealTimers();
  for (const client of clients) client.clear();
  clients.clear();
});

it('renders nothing outside an authorized product state', async () => {
  mockState = { status: 'signed_out' };
  const view = await renderScan();
  expect(view.toJSON()).toBeNull();
});

it('keeps the scan surface mounted offline and explains queued capture behavior', async () => {
  mockState = { status: 'offline_cached', bootstrap };
  await renderScan();
  await waitFor(() => expect(screen.getByText(/Photos stay on this device/)).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Capture shelf' })).toBeTruthy();
});

async function chooseRoom() {
  await waitFor(() => expect(screen.getByTestId('scan-camera')).toBeTruthy());
  await act(async () => {
    screen.getByTestId('scan-camera').props.onCameraReady();
  });
  await fireEvent.press(screen.getByRole('button', { name: 'Choose a room' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'North shelter · Main stockroom' })).toBeTruthy(),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'North shelter · Main stockroom' }));
}

it('requires a room before a capture can be taken', async () => {
  await renderScan();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Choose a room' })).toBeTruthy());

  expect(screen.getByRole('button', { name: 'Capture shelf' })).toBeDisabled();
  expect(
    screen.getByText('Choose a room first so the capture is filed in the right place.'),
  ).toBeTruthy();
});

it('queues a capture, reads it, and keeps an unknown count unanswered', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Bandages',
        quantity: null,
        unit: 'each',
        brand: null,
        codes: [],
        countConfidence: 'low',
        suggestion: null,
      },
    ],
  });

  await renderScan();
  await chooseRoom();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });

  await waitFor(() => expect(mockAnalyze).toHaveBeenCalled());
  expect(mockQueue.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      context: { kind: 'capture_analysis', roomId: 'room-1', source: 'camera' },
      mime: 'image/jpeg',
    }),
  );
  expect(mockAnalyze).toHaveBeenCalledWith({
    idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg',
    uploadKey: 'org-1/user-1/scans/shelf.jpg',
    roomId: 'room-1',
  });

  await waitFor(() => expect(screen.getByText('1 still need a count')).toBeTruthy());
  await fireEvent.press(screen.getByRole('button', { name: 'Edit counts' }));
  expect(screen.getByText('The photo could not establish a count')).toBeTruthy();
});

// A line the photo read but that is not stocked in this room has no row to
// count against — writing it would land on another room's stock. It stays on
// screen, is explained, and is excluded from the save; without the item-create
// capability there is no add path to offer either.
it('will not save a reading that matched no stock in the scanned room', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'each',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: null,
      },
    ],
  });

  await renderScan();
  await chooseRoom();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });

  await waitFor(() => expect(screen.getByRole('header', { name: '1 new item read' })).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Save 0 counts' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );
  expect(screen.queryByRole('button', { name: 'Match 1 new item' })).toBeNull();
  expect(mockCommit).not.toHaveBeenCalled();
  expect(mockCreateRoomItems).not.toHaveBeenCalled();
});

// The release valve, read where the flow is offered: with count-saving off the
// Save button disappears and the panel says so, instead of every press landing
// in the server's capability_disabled 403.
it('says saving is off instead of offering a Save that can only 403', async () => {
  mockState = {
    status: 'ready',
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, atomic_scan_commit: false },
    },
  };
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'each',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: { id: ITEM_ID, name: 'Gloves', score: 1, via: 'code' },
      },
    ],
  });

  await renderScan();
  await chooseRoom();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });

  await waitFor(() => expect(screen.getByText('Saving is off')).toBeTruthy());
  expect(screen.queryByRole('button', { name: /Save \d+ counts?/ })).toBeNull();
  expect(mockCommit).not.toHaveBeenCalled();
});

// With the item-create capability on, the same reading is not a dead end: the
// person adds the new line to THIS room with the count they confirmed, under a
// replay key derived from the capture so a retried add cannot double it.
it('resolves an unmatched label without adding stock and reviews actual units before absolute save', async () => {
  mockState = {
    status: 'ready',
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, onboarding_capture: true },
    },
  };
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'each',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: null,
      },
    ],
  });
  mockCreateRoomItems.mockResolvedValue({
    lines_applied: 1,
    item_ids: ['88888888-8888-4888-8888-888888888888'],
  });

  mockLoadItemDetail.mockResolvedValue({
    item: {
      id: '88888888-8888-4888-8888-888888888888',
      displayName: 'Nitrile gloves',
      unit: 'box',
      quantityOnHand: 10,
      room: { id: 'room-1' },
    },
  });
  mockCommit.mockResolvedValue({ line_count: 1, applied: [], replayed: false });
  await renderScan();
  await chooseRoom();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Match 1 new item' })).toBeTruthy(),
  );
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Match 1 new item' }));
  });

  expect(mockCreateRoomItems).toHaveBeenCalledWith({
    roomId: 'room-1',
    lines: [{ display_name: 'Gloves', quantity: 0 }],
    requestKey: 'pm-shelf-upload-v1.abc.10.jpeg:resolve:0',
  });
  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'Check matched items' })).toBeTruthy(),
  );
  expect(screen.getByText('Nitrile gloves')).toBeTruthy();
  expect(screen.getByText('3 box detected')).toBeTruthy();
  expect(mockCommit).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
  await waitFor(() =>
    expect(mockCommit).toHaveBeenCalledWith({
      idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg:commit',
      roomId: 'room-1',
      lines: [{ inventory_item_id: '88888888-8888-4888-8888-888888888888', counted_quantity: 3 }],
    }),
  );
});

it.each([false, true])(
  'saves a confirmed count once and reports its receipt (refresh fails: %s)',
  async (refreshFails) => {
    mockQueue.inspect.mockResolvedValue([uploadedRecord]);
    mockAnalyze.mockResolvedValue({
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: 3,
          unit: 'each',
          brand: null,
          codes: [],
          countConfidence: 'high',
          suggestion: { id: ITEM_ID, name: 'Gloves', score: 1, via: 'code' },
        },
      ],
    });
    mockCommit.mockResolvedValue({
      commit_id: '99999999-9999-4999-8999-999999999999',
      room_id: 'room-1',
      line_count: 1,
      applied: [
        {
          inventory_item_id: ITEM_ID,
          change_id: '88888888-8888-4888-8888-888888888888',
          previous_quantity: 5,
          counted_quantity: 3,
        },
      ],
      replayed: false,
    });

    await renderScan();
    await chooseRoom();
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save 1 count' })).toBeTruthy());
    if (refreshFails) {
      for (const client of clients) {
        jest.spyOn(client, 'invalidateQueries').mockRejectedValue(new Error('Refresh unavailable'));
      }
    }
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
    });

    // The commit key is derived from the capture's durable key, so a retried save
    // settles on the original receipt rather than counting the shelf twice.
    expect(mockCommit).toHaveBeenCalledWith({
      idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg:commit',
      roomId: 'room-1',
      lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
    });
    await waitFor(() => expect(screen.getByRole('header', { name: 'Count saved' })).toBeTruthy());
    expect(screen.getByText('1 count updated out of 1 confirmed.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save 1 count' })).toBeNull();
    expect(screen.queryByText('Could not save')).toBeNull();
    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(mockQueue.completeAnalysis).toHaveBeenCalledWith(
      { userId: 'user-1', organizationId: 'org-1' },
      uploadedRecord.id,
    );
  },
);

async function chooseVideoFrame() {
  await renderScan();
  await chooseRoom();
  await fireEvent(screen.getByRole('button', { name: 'Capture shelf' }), 'pressIn');
  await fireEvent(screen.getByRole('button', { name: 'Capture shelf' }), 'longPress');
  await act(async () => {
    screen.getByTestId('scan-camera').props.onCameraReady();
  });
  await waitFor(() => expect(screen.getByText('Choose the clearest view')).toBeTruthy());
}

it('keeps video frames and a visible retry when durable enqueue fails', async () => {
  mockQueue.enqueue.mockRejectedValueOnce(new Error('Capture queue is full. Discard a capture.'));
  await chooseVideoFrame();
  await fireEvent.press(screen.getByRole('button', { name: 'Read video frame 1' }));
  await waitFor(() => expect(screen.getByText('Could not keep this view')).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Read video frame 1' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Read video frame 2' })).toBeTruthy();
  expect(removeCaptureFile).not.toHaveBeenCalled();
  expect(mockAnalyze).not.toHaveBeenCalled();

  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({ engine: 'claude', items: [] });
  await fireEvent.press(screen.getByRole('button', { name: 'Read video frame 1' }));
  await waitFor(() => expect(screen.queryByText('Choose the clearest view')).toBeNull());
  expect(mockQueue.enqueue).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sourceFilePath: 'file:///frame-1.jpg',
      preserveSource: true,
    }),
  );
  expect(removeCaptureFile).toHaveBeenCalledWith('file:///frame-1.jpg');
  expect(removeCaptureFile).toHaveBeenCalledWith('file:///frame-2.jpg');
});

it('releases video choices after durable enqueue even when analysis fails', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockRejectedValueOnce(new Error('Reading unavailable'));
  await chooseVideoFrame();
  await fireEvent.press(screen.getByRole('button', { name: 'Read video frame 1' }));
  await waitFor(() => expect(screen.queryByText('Choose the clearest view')).toBeNull());
  expect(screen.getByText('Reading unavailable')).toBeTruthy();
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  expect(removeCaptureFile).toHaveBeenCalledTimes(2);
});

it('releases offline video choices after the queue owns the frame without running analysis', async () => {
  jest.useFakeTimers();
  mockState = { status: 'offline_cached', bootstrap };
  mockQueue.inspect.mockResolvedValue([{ ...uploadedRecord, status: 'pending', remoteKey: null }]);
  await chooseVideoFrame();
  await fireEvent.press(screen.getByRole('button', { name: 'Read video frame 1' }));
  await act(async () => {
    await jest.advanceTimersByTimeAsync(20_000);
  });
  await waitFor(() => expect(screen.queryByText('Choose the clearest view')).toBeNull());
  expect(mockQueue.enqueue).toHaveBeenCalledTimes(1);
  expect(mockAnalyze).not.toHaveBeenCalled();
  expect(removeCaptureFile).toHaveBeenCalledTimes(2);
  expect(mockQueue.discard).not.toHaveBeenCalled();
  jest.useRealTimers();
});

it('explains an unavailable legacy preview while leaving the saved reading reviewable', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({ engine: 'claude', items: [] });
  await renderScan();
  await chooseRoom();
  await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  const preview = await screen.findByLabelText('Shelf photo being reviewed');
  await fireEvent(preview, 'error', { nativeEvent: { error: 'File no longer exists' } });
  expect(screen.getByText('Photo preview unavailable')).toBeTruthy();
  expect(screen.queryByLabelText('Shelf photo being reviewed')).toBeNull();
  expect(screen.getByText('No readings to save')).toBeTruthy();
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  expect(mockCommit).not.toHaveBeenCalled();
});

it('offers a settings route when camera access is refused for good', async () => {
  mockCameraPermission.mockResolvedValue({
    status: 'denied',
    canAskAgain: false,
    canOpenSettings: true,
  });

  await renderScan();

  await waitFor(() => expect(screen.getByRole('header', { name: 'Access is off' })).toBeTruthy());
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Open settings' }));
  });
  expect(mockOpenSettings).toHaveBeenCalled();
});

it('resolves a scanned barcode against the organization catalog', async () => {
  mockLookup.mockResolvedValue({
    code: '012345678905',
    match: { id: 'item-1', name: 'Nitrile gloves', score: 1, via: 'code' },
  });

  await renderScan();
  await waitFor(() => expect(screen.getByTestId('scan-camera')).toBeTruthy());
  expect(screen.queryByRole('button', { name: 'Barcode' })).toBeNull();

  const camera = screen.getByTestId('scan-camera');
  await act(async () => {
    camera.props.onBarcodeScanned({ data: '012345678905', type: 'ean13' });
  });

  await waitFor(() => expect(screen.getByText('Nitrile gloves')).toBeTruthy());
  expect(mockLookup).toHaveBeenCalledWith('012345678905');
});

it('retains edited counts and the captured room through offline recovery', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'each',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: { id: ITEM_ID, name: 'Gloves', score: 1, via: 'code' },
      },
    ],
  });
  const view = await renderScan();
  await chooseRoom();
  await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit counts' })).toBeTruthy());
  await fireEvent.press(screen.getByRole('button', { name: 'Edit counts' }));
  await fireEvent.changeText(screen.getByLabelText('Count for Gloves'), '7');
  mockState = { status: 'offline_cached', bootstrap };
  await view.rerender(<ScanRoute />);
  expect(screen.getByLabelText('Count for Gloves').props.value).toBe('7');
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  mockState = { status: 'ready', bootstrap };
  await view.rerender(<ScanRoute />);
  expect(screen.getByLabelText('Count for Gloves').props.value).toBe('7');
  await fireEvent.changeText(screen.getByLabelText('Count for Gloves'), '');
  expect(screen.getByRole('button', { name: 'Save 0 counts' })).toBeDisabled();
});

it('keeps failed analysis available to read again from the queue', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockRejectedValueOnce(new Error('Reading interrupted'));
  await renderScan();
  await chooseRoom();
  await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  await waitFor(() => expect(screen.getByText('Reading interrupted')).toBeTruthy());
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  mockAnalyze.mockResolvedValue({ engine: 'claude', items: [] });
  await fireEvent.press(screen.getByRole('button', { name: 'Captures (1)' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Read capture' }));
  await waitFor(() => expect(screen.getByText('No readings to save')).toBeTruthy());
  expect(mockAnalyze).toHaveBeenLastCalledWith(
    expect.objectContaining({ roomId: 'room-1', idempotencyKey: uploadedRecord.idempotencyKey }),
  );
});

it('locks the confirmed count after an uncertain response and retries the exact same write', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'box',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: { id: ITEM_ID, name: 'Gloves', score: 1, via: 'code' },
      },
    ],
  });
  mockCommit
    .mockRejectedValueOnce(new Error('Response lost'))
    .mockResolvedValueOnce({ line_count: 1, applied: [], replayed: true });
  await renderScan();
  await chooseRoom();
  await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Edit counts' }));
  await fireEvent.changeText(screen.getByLabelText('Count for Gloves'), '6');
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
  await screen.findAllByText('Response lost');
  expect(screen.getByLabelText('Count for Gloves').props.editable).toBe(false);
  expect(screen.getByRole('button', { name: 'Change item: Gloves' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Remove reading: Gloves' })).toBeDisabled();
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
  await screen.findByRole('header', { name: 'Count saved' });
  expect(mockCommit.mock.calls[1]![0]).toEqual(mockCommit.mock.calls[0]![0]);
  expect(mockCommit.mock.calls[1]![0].lines[0].counted_quantity).toBe(6);
});

it('restores the frozen confirmation after restart without reanalyzing or changing its write', async () => {
  const confirmedCount = {
    roomId: 'room-1',
    requestId: `${uploadedRecord.idempotencyKey}:commit`,
    engine: 'claude',
    items: [
      {
        key: 'original',
        name: 'Nitrile gloves',
        unit: 'box',
        quantity: 6,
        inventoryItemId: ITEM_ID,
        codes: ['0123'],
        countConfidence: 'high',
      },
    ],
  };
  mockQueue.inspect.mockResolvedValue([{ ...uploadedRecord, confirmedCount }]);
  mockCommit.mockResolvedValue({ line_count: 1, applied: [], replayed: true });
  await renderScan();
  await fireEvent.press(await screen.findByRole('button', { name: 'Captures (1)' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Retry saved count' }));
  await screen.findByText('Nitrile gloves');
  expect(screen.getByText('6 box detected')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit counts' })).toBeNull();
  expect(mockAnalyze).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
  await screen.findByRole('header', { name: 'Count saved' });
  expect(mockCommit).toHaveBeenCalledWith({
    idempotencyKey: confirmedCount.requestId,
    roomId: 'room-1',
    lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 6, codes: ['0123'] }],
  });
  expect(mockQueue.confirmCount).toHaveBeenCalledWith(
    expect.anything(),
    uploadedRecord.id,
    confirmedCount,
  );
});

it('does not send a count when its durable confirmation cannot be saved', async () => {
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockAnalyze.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Gloves',
        quantity: 3,
        unit: 'box',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: { id: ITEM_ID, name: 'Gloves', score: 1, via: 'code' },
      },
    ],
  });
  mockQueue.confirmCount.mockRejectedValueOnce(new Error('Device storage unavailable'));
  await renderScan();
  await chooseRoom();
  await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Edit counts' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 count' }));
  await screen.findAllByText('Device storage unavailable');
  expect(mockCommit).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Count for Gloves').props.editable).toBe(true);
});
