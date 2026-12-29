import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MobileInventoryItem, MobileScanAnalysis } from '@procuremate/shared-types';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import type * as ReactModule from 'react';
import type * as ReactNativeModule from 'react-native';

import { loadInventory, createRoomItems, loadItemDetail } from '../../../lib/api/inventory';
import { analyzeScanUpload, commitScanCount } from '../../../lib/api/scan';
import { ids, moveInventoryItem, recountPlan } from '../../../test/tracking-fixtures';
import { RoomCountForm } from '../room-count-form';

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
        recordAsync: jest.fn(),
        stopRecording: jest.fn(),
      }));
      return <View {...props} />;
    }),
  };
});

const mockGranted = { status: 'granted', canAskAgain: true, canOpenSettings: false } as const;
const mockDenied = { status: 'denied', canAskAgain: true, canOpenSettings: false } as const;

const mockTakePicture = jest.fn();
const mockCameraPermission = jest.fn();
const mockRequestCamera = jest.fn();
jest.mock('../../../lib/device/camera', () => ({
  captureCameraImage: (...args: unknown[]) => mockTakePicture(...args),
  getCameraPermission: () => mockCameraPermission(),
  requestCameraPermission: () => mockRequestCamera(),
  readBarcodeResult: jest.fn(),
}));
jest.mock('../../../lib/device/photo-library', () => ({
  getPhotoLibraryPermission: () => Promise.resolve(mockGranted),
  pickPhoto: jest.fn(),
  requestPhotoLibraryPermission: () => Promise.resolve(mockGranted),
}));
jest.mock('../../../lib/device/settings', () => ({ openDeviceSettings: jest.fn() }));

jest.mock('../../../lib/api/inventory', () => ({
  createRoomItems: jest.fn(),
  loadItemDetail: jest.fn(),
  loadInventory: jest.fn(),
}));
jest.mock('../../../lib/api/scan', () => ({
  analyzeScanUpload: jest.fn(),
  commitScanCount: jest.fn(),
  lookupBarcode: jest.fn(),
}));

const mockQueue = {
  completeAnalysis: jest.fn(),
  discard: jest.fn(),
  enqueue: jest.fn(),
  inspect: jest.fn(),
  recover: jest.fn(),
  retry: jest.fn(),
};
jest.mock('../../../lib/offline/runtime-capture-queue', () => ({
  getRuntimeCaptureQueue: () => mockQueue,
}));

const loadInventoryMock = jest.mocked(loadInventory);
const analyzeMock = jest.mocked(analyzeScanUpload);
const commitMock = jest.mocked(commitScanCount);

const MASKS_ID = '11111111-1111-4111-8111-111111111112';
const ELSEWHERE_ID = '11111111-1111-4111-8111-111111111199';
const masks: MobileInventoryItem = {
  ...moveInventoryItem,
  id: MASKS_ID,
  displayName: 'Masks',
  quantityOnHand: 9,
};
const scope = { userId: 'user-1', organizationId: 'org-1' };
const room = recountPlan.rooms[0]!;

const uploadedRecord = {
  attempts: 0,
  byteSize: 10,
  cleanupAttempts: 0,
  context: { kind: 'capture_analysis', roomId: ids.room, source: 'camera' },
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

const reading: MobileScanAnalysis = {
  engine: 'claude',
  items: [
    {
      name: 'Gloves',
      quantity: 7,
      unit: 'box',
      brand: null,
      codes: [],
      countConfidence: 'high',
      suggestion: { id: ids.item, name: 'Gloves', score: 1, via: 'code' },
    },
    {
      name: 'Bandages',
      quantity: 2,
      unit: 'each',
      brand: null,
      codes: [],
      countConfidence: 'high',
      suggestion: null,
    },
    {
      name: 'Tape',
      quantity: 3,
      unit: 'each',
      brand: null,
      codes: [],
      countConfidence: 'low',
      suggestion: { id: ELSEWHERE_ID, name: 'Tape', score: 1, via: 'name' },
    },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  loadInventoryMock.mockResolvedValue({
    items: [moveInventoryItem, masks],
    nextCursor: null,
    total: 2,
  });
  mockCameraPermission.mockResolvedValue(mockGranted);
  mockRequestCamera.mockResolvedValue(mockGranted);
  mockQueue.inspect.mockResolvedValue([uploadedRecord]);
  mockQueue.recover.mockResolvedValue(undefined);
  mockQueue.enqueue.mockResolvedValue({ ...uploadedRecord, status: 'pending', remoteKey: null });
  mockQueue.completeAnalysis.mockResolvedValue(true);
  mockTakePicture.mockResolvedValue({ uri: 'file:///capture.jpg', width: 10, height: 10 });
  analyzeMock.mockResolvedValue(reading);
  commitMock.mockResolvedValue({
    commit_id: '55555555-5555-4555-8555-555555555555',
    room_id: ids.room,
    line_count: 2,
    applied: [],
    replayed: false,
  });
});

afterEach(async () => {
  await cleanup();
});

async function renderForm(captureScope: typeof scope | null = scope) {
  const onAdvance = jest.fn();
  const onSaved = jest.fn().mockResolvedValue(undefined);
  await render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <RoomCountForm
        captureScope={captureScope}
        isLastRoom={false}
        onAdvance={onAdvance}
        onSaved={onSaved}
        room={room}
      />
    </QueryClientProvider>,
  );
  await screen.findByLabelText('Gloves count');
  return { onAdvance, onSaved };
}

async function captureShelf(expectedReadings = 1) {
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });
  await act(async () => {
    await fireEvent(screen.getByTestId('scan-camera'), 'cameraReady');
  });
  await act(async () => {
    await fireEvent.press(screen.getAllByRole('button', { name: 'Capture shelf' }).at(-1)!);
  });
  await waitFor(() => expect(analyzeMock).toHaveBeenCalledTimes(expectedReadings));
  await waitFor(() => expect(screen.queryByTestId('scan-camera')).toBeNull());
}

it('offers Capture shelf only where the scan screen would open a camera', async () => {
  await renderForm(null);
  expect(screen.queryByRole('button', { name: 'Capture shelf' })).toBeNull();
  await cleanup();

  await renderForm();
  expect(screen.getByRole('button', { name: 'Capture shelf' })).toBeTruthy();
});

it('prefills only the lines the camera matched here and notes the rest', async () => {
  await renderForm();

  await captureShelf();

  expect(analyzeMock).toHaveBeenCalledWith({
    idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg',
    uploadKey: 'org-1/user-1/scans/shelf.jpg',
    roomId: ids.room,
  });
  expect(screen.getByLabelText('Gloves count').props.value).toBe('7');
  expect(screen.getByText('From the camera — check it')).toBeTruthy();
  expect(screen.getByLabelText('Masks count').props.value).toBe('9');
  expect(screen.getByText('Unchanged')).toBeTruthy();
  expect(screen.getByText("2 items the camera saw are not in this room's list.")).toBeTruthy();
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  // The reading is not a count: nothing was written.
  expect(commitMock).not.toHaveBeenCalled();
});

it('keeps the camera hint on a line an earlier photo filled when a second photo misses it', async () => {
  const masksOnly: MobileScanAnalysis = {
    engine: 'claude',
    items: [
      {
        name: 'Masks',
        quantity: 5,
        unit: 'box',
        brand: null,
        codes: [],
        countConfidence: 'high',
        suggestion: { id: MASKS_ID, name: 'Masks', score: 1, via: 'code' },
      },
    ],
  };
  analyzeMock.mockResolvedValueOnce(reading).mockResolvedValueOnce(masksOnly);
  await renderForm();

  await captureShelf();
  expect(screen.getAllByText('From the camera — check it')).toHaveLength(1);

  await captureShelf(2);

  // Gloves still holds the first photo's 7 — nobody typed it — so its hint stays.
  expect(screen.getByLabelText('Gloves count').props.value).toBe('7');
  expect(screen.getByLabelText('Masks count').props.value).toBe('5');
  expect(screen.getAllByText('From the camera — check it')).toHaveLength(2);
  expect(screen.queryByText('Unchanged')).toBeNull();
  // The note is about the latest photo, which saw nothing unfamiliar.
  expect(screen.queryByText(/the camera saw/)).toBeNull();
});

it('leaves the form untouched when the capture is cancelled', async () => {
  await renderForm();
  await fireEvent.changeText(screen.getByLabelText('Masks count'), '8');

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });
  expect(screen.getByTestId('scan-camera')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Info' }));
  expect(
    screen.getByText(
      "Shelf photos are sent to ProcureMate's hosted vision service to be read, so they leave this building. Point the camera at stock, not at people.",
    ),
  ).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Keep counting by hand' }));
  });

  expect(screen.queryByTestId('scan-camera')).toBeNull();
  expect(mockTakePicture).not.toHaveBeenCalled();
  expect(analyzeMock).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Gloves count').props.value).toBe('4');
  expect(screen.getByLabelText('Masks count').props.value).toBe('8');
  expect(screen.queryByText(/the camera saw/)).toBeNull();
});

it('lets an edit after the prefill win, and Save sends what is on screen', async () => {
  await renderForm();
  await captureShelf();

  await fireEvent.changeText(screen.getByLabelText('Gloves count'), '6');
  expect(screen.queryByText('From the camera — check it')).toBeNull();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });

  expect(mockQueue.completeAnalysis).toHaveBeenCalledWith(scope, uploadedRecord.id);
  expect(commitMock).toHaveBeenCalledTimes(1);
  expect(commitMock.mock.calls[0]![0].lines).toEqual([
    { inventory_item_id: ids.item, counted_quantity: 6 },
    { inventory_item_id: MASKS_ID, counted_quantity: 9 },
  ]);
});

it('sends the prefilled numbers when the person saves them as they are', async () => {
  await renderForm();
  await captureShelf();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });

  expect(commitMock).toHaveBeenCalledWith({
    idempotencyKey: expect.stringMatching(/^recount-/),
    roomId: ids.room,
    lines: [
      { inventory_item_id: ids.item, counted_quantity: 7 },
      { inventory_item_id: MASKS_ID, counted_quantity: 9 },
    ],
  });
});

it('gates the camera exactly as the scan screen does when access is off', async () => {
  mockCameraPermission.mockResolvedValue(mockDenied);
  await renderForm();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Capture shelf' }));
  });

  expect(await screen.findByRole('header', { name: 'Access is off' })).toBeTruthy();
  expect(screen.getByText('ProcureMate needs camera access to read a shelf.')).toBeTruthy();
  expect(screen.queryByTestId('scan-camera')).toBeNull();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Allow access' }));
  });
  expect(mockRequestCamera).toHaveBeenCalled();
  expect(screen.getByLabelText('Gloves count').props.value).toBe('4');
});

it('retains the captured source after a failed save and releases it only when skipped', async () => {
  commitMock.mockRejectedValueOnce(new Error('Save failed'));
  const { onAdvance } = await renderForm();
  await captureShelf();
  await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  await screen.findByText('Save failed');
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Gloves count').props.value).toBe('7');
  await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  await waitFor(() =>
    expect(mockQueue.completeAnalysis).toHaveBeenCalledWith(scope, uploadedRecord.id),
  );
  expect(onAdvance).toHaveBeenCalledTimes(1);
});

async function stageNewIdentity(source: string, name: string) {
  await fireEvent.press(screen.getByRole('button', { name: `Change item: ${source}` }));
  await fireEvent.changeText(screen.getByLabelText('Find the correct item'), name);
  await fireEvent.press(await screen.findByRole('button', { name: `Use new name: ${name}` }));
  await fireEvent.press(screen.getByRole('button', { name: 'Use this item' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Keep this item correction' }));
}

it('validates the replacement count when a correction targets a row with an empty draft', async () => {
  await renderForm();
  await fireEvent.changeText(screen.getByLabelText('Masks count'), '');
  expect(screen.getByRole('button', { name: 'Save this room' })).toBeDisabled();
  await fireEvent.press(screen.getByRole('button', { name: 'Change item: Gloves' }));
  await fireEvent.press(await screen.findByRole('radio', { name: 'Masks · box' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Use this item' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Keep this item correction' }));

  const correctedFields = screen.getAllByLabelText('Masks count');
  expect(correctedFields.map((field) => field.props.value)).toEqual(['4', '4']);
  expect(screen.queryByText('Enter a whole number, 0 or more.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Save room changes' })).toBeEnabled();

  const sourceField = correctedFields.find((field) => field.props.editable)!;
  await fireEvent.changeText(sourceField, '');
  expect(screen.getByRole('button', { name: 'Save room changes' })).toBeDisabled();
  await fireEvent.changeText(sourceField, '6');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
  expect(commitMock.mock.calls[0]![0].lines).toEqual([
    { inventory_item_id: ids.item, counted_quantity: 0 },
    { inventory_item_id: MASKS_ID, counted_quantity: 6 },
  ]);
});

it('checks the actual new item identity and unit before committing retained stock', async () => {
  jest.mocked(createRoomItems).mockResolvedValue({ item_ids: [ELSEWHERE_ID], lines_applied: 1 });
  jest.mocked(loadItemDetail).mockResolvedValue({
    item: { ...masks, id: ELSEWHERE_ID, displayName: 'Disinfectant wipes', unit: 'each' },
    recentActivity: [],
    bestOffer: null,
  });
  await renderForm();
  await stageNewIdentity('Gloves', 'Wipes');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByRole('header', { name: 'Check the resolved items' });
  expect(screen.getByText(/Gloves → Disinfectant wipes: 4 each/)).toBeTruthy();
  expect(commitMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Use these resolved items' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
  expect(commitMock.mock.calls[0]![0].lines).toEqual([
    { inventory_item_id: ids.item, counted_quantity: 0 },
    { inventory_item_id: MASKS_ID, counted_quantity: 9 },
    { inventory_item_id: ELSEWHERE_ID, counted_quantity: 4 },
  ]);
});

it('reuses the successful create receipt after metadata failure while keeping counts editable', async () => {
  jest.mocked(createRoomItems).mockResolvedValue({ item_ids: [ELSEWHERE_ID], lines_applied: 1 });
  jest
    .mocked(loadItemDetail)
    .mockRejectedValueOnce(new Error('Metadata unavailable'))
    .mockResolvedValue({
      item: { ...masks, id: ELSEWHERE_ID, displayName: 'Wipes', unit: 'each' },
      recentActivity: [],
      bestOffer: null,
    });
  await renderForm();
  await stageNewIdentity('Gloves', 'Wipes');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByText('Metadata unavailable');
  expect(screen.getByLabelText('Wipes count').props.editable).toBe(true);
  await fireEvent.changeText(screen.getByLabelText('Wipes count'), '6');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByRole('header', { name: 'Check the resolved items' });
  expect(screen.getByText(/Gloves → Wipes: 6 each/)).toBeTruthy();
  expect(createRoomItems).toHaveBeenCalledTimes(1);
  expect(commitMock).not.toHaveBeenCalled();
});

it('allows fixing canonical collisions without losing captured counts and rotates a changed create payload', async () => {
  jest
    .mocked(createRoomItems)
    .mockResolvedValueOnce({ item_ids: [ELSEWHERE_ID, ELSEWHERE_ID], lines_applied: 2 })
    .mockResolvedValueOnce({ item_ids: [ELSEWHERE_ID], lines_applied: 1 });
  jest.mocked(loadItemDetail).mockResolvedValue({
    item: { ...masks, id: ELSEWHERE_ID, displayName: 'Wipes', unit: 'each' },
    recentActivity: [],
    bestOffer: null,
  });
  await renderForm();
  await captureShelf();
  await stageNewIdentity('Gloves', 'Wipes');
  await stageNewIdentity('Masks', 'Cleaning wipes');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByText(
    'Two corrections use the same item. Check the item choices before saving.',
  );
  expect(screen.getByLabelText('Wipes count').props.value).toBe('7');
  expect(screen.getByLabelText('Wipes count').props.editable).toBe(true);
  expect(mockQueue.completeAnalysis).not.toHaveBeenCalled();
  expect(commitMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Change item: Masks' }));
  await fireEvent.press(await screen.findByRole('radio', { name: 'Masks · box' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Use this item' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Keep this item correction' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByRole('header', { name: 'Check the resolved items' });
  const calls = jest.mocked(createRoomItems).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0]![0].requestKey).not.toBe(calls[1]![0].requestKey);
  expect(commitMock).not.toHaveBeenCalled();
});

it('rejects a resolved item moved to another room without freezing the draft', async () => {
  jest.mocked(createRoomItems).mockResolvedValue({ item_ids: [ELSEWHERE_ID], lines_applied: 1 });
  jest.mocked(loadItemDetail).mockResolvedValue({
    item: { ...masks, id: ELSEWHERE_ID, room: { id: ELSEWHERE_ID, name: 'Other room' } },
    recentActivity: [],
    bestOffer: null,
  });
  await renderForm();
  await stageNewIdentity('Gloves', 'Wipes');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room changes' }));
  await screen.findByText('The resolved item is no longer in this room. Choose the item again.');
  expect(screen.getByLabelText('Wipes count').props.editable).toBe(true);
  expect(commitMock).not.toHaveBeenCalled();
});
