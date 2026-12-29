import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';

import {
  getPhotoLibraryPermission,
  pickPhoto,
  requestPhotoLibraryPermission,
} from '../photo-library';

jest.mock('expo-image-picker', () => ({
  getMediaLibraryPermissionsAsync: jest.fn(),
  requestMediaLibraryPermissionsAsync: jest.fn(),
  launchImageLibraryAsync: jest.fn(),
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied' },
}));
jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: jest.fn(),
  SaveFormat: { JPEG: 'jpeg' },
}));

const getPermission = jest.mocked(ImagePicker.getMediaLibraryPermissionsAsync);
const requestPermission = jest.mocked(ImagePicker.requestMediaLibraryPermissionsAsync);
const launchLibrary = jest.mocked(ImagePicker.launchImageLibraryAsync);
const manipulateAsync = jest.mocked(ImageManipulator.manipulateAsync);

beforeEach(() => {
  jest.clearAllMocks();
  manipulateAsync.mockResolvedValue({
    uri: 'file:///private/normalized.jpg',
    width: 1500,
    height: 2000,
  });
});

it('preserves limited photo-library access as a usable permission state', async () => {
  getPermission.mockResolvedValue({
    status: ImagePicker.PermissionStatus.GRANTED,
    granted: true,
    canAskAgain: true,
    expires: 'never',
    accessPrivileges: 'limited',
  });

  await expect(getPhotoLibraryPermission()).resolves.toEqual({
    status: 'limited',
    canAskAgain: true,
    canOpenSettings: true,
  });
});

it('reports denied photo-library access and requests recovery explicitly', async () => {
  requestPermission.mockResolvedValue({
    status: ImagePicker.PermissionStatus.DENIED,
    granted: false,
    canAskAgain: false,
    expires: 'never',
    accessPrivileges: 'none',
  });

  await expect(requestPhotoLibraryPermission()).resolves.toEqual({
    status: 'denied',
    canAskAgain: false,
    canOpenSettings: true,
  });
});

it('returns an explicit cancellation without normalizing an image', async () => {
  launchLibrary.mockResolvedValue({ canceled: true, assets: null });

  await expect(pickPhoto()).resolves.toEqual({
    status: 'cancelled',
  });
  expect(manipulateAsync).not.toHaveBeenCalled();
});

it('selects one image and returns a bounded JPEG without base64 data', async () => {
  launchLibrary.mockResolvedValue({
    canceled: false,
    assets: [
      {
        assetId: 'asset-1',
        uri: 'file:///private/library.png',
        width: 3000,
        height: 4000,
        type: 'image',
        fileName: 'stock.png',
        fileSize: 1_000_000,
        mimeType: 'image/png',
        duration: null,
        exif: null,
        base64: null,
        pairedVideoAsset: null,
      },
    ],
  });

  await expect(pickPhoto()).resolves.toEqual({
    status: 'selected',
    image: {
      uri: 'file:///private/normalized.jpg',
      width: 1500,
      height: 2000,
      mimeType: 'image/jpeg',
    },
  });
  expect(launchLibrary).toHaveBeenCalledWith({
    allowsEditing: false,
    allowsMultipleSelection: false,
    base64: false,
    exif: false,
    mediaTypes: ['images'],
    quality: 1,
  });
  expect(manipulateAsync).toHaveBeenCalledWith(
    'file:///private/library.png',
    [{ resize: { height: 2048 } }],
    { compress: 0.82, format: 'jpeg' },
  );
});
