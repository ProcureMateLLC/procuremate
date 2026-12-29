import * as ImagePicker from 'expo-image-picker';

import { normalizeDevicePermission, type DevicePermission } from './device-permission';
import { normalizeDeviceImage, type DeviceImage } from './image-normalization';

export type PhotoLibraryResult =
  { status: 'cancelled' } | { status: 'selected'; image: DeviceImage };

function normalizePhotoPermission(
  permission: ImagePicker.MediaLibraryPermissionResponse,
): DevicePermission {
  return normalizeDevicePermission(permission, permission.accessPrivileges === 'limited');
}

export async function getPhotoLibraryPermission(): Promise<DevicePermission> {
  return normalizePhotoPermission(await ImagePicker.getMediaLibraryPermissionsAsync());
}

export async function requestPhotoLibraryPermission(): Promise<DevicePermission> {
  return normalizePhotoPermission(await ImagePicker.requestMediaLibraryPermissionsAsync());
}

export async function pickPhoto(): Promise<PhotoLibraryResult> {
  const result = await ImagePicker.launchImageLibraryAsync({
    allowsEditing: false,
    allowsMultipleSelection: false,
    base64: false,
    exif: false,
    mediaTypes: ['images'],
    quality: 1,
  });
  if (result.canceled) return { status: 'cancelled' };

  const asset = result.assets[0];
  if (!asset) throw new Error('The photo library did not return an image');

  return {
    status: 'selected',
    image: await normalizeDeviceImage(asset),
  };
}
