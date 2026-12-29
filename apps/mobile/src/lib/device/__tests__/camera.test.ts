import { Camera, PermissionStatus } from 'expo-camera';
import { File } from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';

import {
  captureCameraImage,
  getCameraPermission,
  readBarcodeResult,
  requestCameraPermission,
} from '../camera';

jest.mock('expo-camera', () => ({
  Camera: {
    getCameraPermissionsAsync: jest.fn(),
    requestCameraPermissionsAsync: jest.fn(),
  },
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied' },
}));
jest.mock('expo-file-system', () => ({ File: jest.fn() }));
jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: jest.fn(),
  SaveFormat: { JPEG: 'jpeg' },
}));

const deleteSourceFile = jest.fn();
const mockFile = jest.mocked(File);
const manipulateAsync = jest.mocked(ImageManipulator.manipulateAsync);
const mockGetCameraPermissionsAsync = jest.mocked(Camera.getCameraPermissionsAsync);
const mockRequestCameraPermissionsAsync = jest.mocked(Camera.requestCameraPermissionsAsync);

beforeEach(() => {
  jest.clearAllMocks();
  mockFile.mockImplementation(
    () => ({ delete: deleteSourceFile, exists: true }) as unknown as File,
  );
  manipulateAsync.mockResolvedValue({
    uri: 'file:///private/normalized.jpg',
    width: 2048,
    height: 1536,
  });
});

it('reports an already granted camera permission without asking again', async () => {
  mockGetCameraPermissionsAsync.mockResolvedValue({
    status: PermissionStatus.GRANTED,
    granted: true,
    canAskAgain: true,
    expires: 'never',
  });

  await expect(getCameraPermission()).resolves.toEqual({
    status: PermissionStatus.GRANTED,
    canAskAgain: true,
    canOpenSettings: false,
  });
  expect(mockRequestCameraPermissionsAsync).not.toHaveBeenCalled();
});

it('reports a blocked camera permission with a settings recovery path', async () => {
  mockGetCameraPermissionsAsync.mockResolvedValue({
    status: PermissionStatus.DENIED,
    granted: false,
    canAskAgain: false,
    expires: 'never',
  });

  await expect(getCameraPermission()).resolves.toEqual({
    status: 'denied',
    canAskAgain: false,
    canOpenSettings: true,
  });
});

it('reports retryable camera denial without claiming settings are required', async () => {
  mockGetCameraPermissionsAsync.mockResolvedValue({
    status: PermissionStatus.DENIED,
    granted: false,
    canAskAgain: true,
    expires: 'never',
  });

  await expect(getCameraPermission()).resolves.toEqual({
    status: 'denied',
    canAskAgain: true,
    canOpenSettings: false,
  });
});

it('returns the native result when camera permission is requested', async () => {
  mockRequestCameraPermissionsAsync.mockResolvedValue({
    status: PermissionStatus.GRANTED,
    granted: true,
    canAskAgain: true,
    expires: 'never',
  });

  await expect(requestCameraPermission()).resolves.toEqual({
    status: PermissionStatus.GRANTED,
    canAskAgain: true,
    canOpenSettings: false,
  });
});

it('preserves a non-empty barcode result and rejects an empty scan', () => {
  expect(readBarcodeResult({ data: '0012345678905', type: 'ean13' })).toEqual({
    data: '0012345678905',
    type: 'ean13',
  });
  expect(readBarcodeResult({ data: '', type: 'qr' })).toBeUndefined();
});

it('captures a still image and returns its normalized private file', async () => {
  const takePictureAsync = jest.fn().mockResolvedValue({
    uri: 'file:///private/camera.heic',
    width: 4032,
    height: 3024,
  });

  await expect(captureCameraImage({ takePictureAsync })).resolves.toEqual({
    uri: 'file:///private/normalized.jpg',
    width: 2048,
    height: 1536,
    mimeType: 'image/jpeg',
  });
  expect(takePictureAsync).toHaveBeenCalledWith({ quality: 1, skipProcessing: false });
  expect(manipulateAsync).toHaveBeenCalledWith(
    'file:///private/camera.heic',
    [{ resize: { width: 2048 } }],
    { compress: 0.82, format: 'jpeg' },
  );
  expect(mockFile).toHaveBeenCalledTimes(1);
  expect(mockFile).toHaveBeenCalledWith('file:///private/camera.heic');
  expect(mockFile).not.toHaveBeenCalledWith('file:///private/normalized.jpg');
  expect(deleteSourceFile).toHaveBeenCalledTimes(1);
});

it('deletes the camera source and preserves the normalization error when preparation fails', async () => {
  const normalizationError = new Error('Image manipulator failed');
  const remove = jest.fn();
  const takePictureAsync = jest.fn().mockResolvedValue({
    uri: 'file:///private/camera.heic',
    width: 4032,
    height: 3024,
  });
  manipulateAsync.mockRejectedValueOnce(normalizationError);

  await expect(captureCameraImage({ takePictureAsync }, { remove })).rejects.toBe(
    normalizationError,
  );
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith('file:///private/camera.heic');
  expect(remove).not.toHaveBeenCalledWith('file:///private/normalized.jpg');
});

it('does not delete an arbitrary path when the camera returns no frame', async () => {
  const remove = jest.fn();
  const takePictureAsync = jest.fn().mockResolvedValue(undefined);

  await expect(captureCameraImage({ takePictureAsync }, { remove })).rejects.toThrow(
    'The camera did not return an image',
  );
  expect(remove).not.toHaveBeenCalled();
});

it('does not delete the returned file when normalization defensively returns the same URI', async () => {
  const remove = jest.fn();
  const takePictureAsync = jest.fn().mockResolvedValue({
    uri: 'file:///private/camera.jpg',
    width: 1200,
    height: 900,
  });
  manipulateAsync.mockResolvedValueOnce({
    uri: 'file:///private/camera.jpg',
    width: 1200,
    height: 900,
  });

  await expect(captureCameraImage({ takePictureAsync }, { remove })).resolves.toMatchObject({
    uri: 'file:///private/camera.jpg',
  });
  expect(remove).not.toHaveBeenCalled();
});

it('surfaces path-free cleanup rejection after successful normalization', async () => {
  const remove = jest.fn().mockRejectedValue(new Error('native private path detail'));
  const takePictureAsync = jest.fn().mockResolvedValue({
    uri: 'file:///private/camera.heic',
    width: 4032,
    height: 3024,
  });

  await expect(captureCameraImage({ takePictureAsync }, { remove })).rejects.toThrow(
    'The camera source image could not be cleaned up',
  );
});

it('preserves both normalization and cleanup failures without exposing a path', async () => {
  const normalizationError = new Error('normalization failed');
  const cleanupError = new Error('cleanup failed');
  const remove = jest.fn().mockRejectedValue(cleanupError);
  const takePictureAsync = jest.fn().mockResolvedValue({
    uri: 'file:///private/camera.heic',
    width: 4032,
    height: 3024,
  });
  manipulateAsync.mockRejectedValueOnce(normalizationError);

  await expect(captureCameraImage({ takePictureAsync }, { remove })).rejects.toMatchObject({
    message: 'The camera image could not be prepared or cleaned up',
    errors: [normalizationError, cleanupError],
  });
});
