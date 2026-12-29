import { Camera, type BarcodeScanningResult } from 'expo-camera';
import { File } from 'expo-file-system';

import { normalizeDevicePermission, type DevicePermission } from './device-permission';
import { normalizeDeviceImage, type DeviceImage } from './image-normalization';

export type CameraCaptureHandle = {
  takePictureAsync(options: {
    quality: number;
    skipProcessing: boolean;
  }): Promise<{ uri: string; width: number; height: number } | undefined>;
};

export type CameraSourceFiles = {
  remove(uri: string): void | Promise<void>;
};

const expoCameraSourceFiles: CameraSourceFiles = {
  remove(uri) {
    const source = new File(uri);
    if (source.exists) source.delete();
  },
};

export async function getCameraPermission(): Promise<DevicePermission> {
  return normalizeDevicePermission(await Camera.getCameraPermissionsAsync());
}

export async function requestCameraPermission(): Promise<DevicePermission> {
  return normalizeDevicePermission(await Camera.requestCameraPermissionsAsync());
}

export function readBarcodeResult(
  value: Pick<BarcodeScanningResult, 'data' | 'type'>,
): Pick<BarcodeScanningResult, 'data' | 'type'> | undefined {
  if (value.data.length === 0) return undefined;
  return { data: value.data, type: value.type };
}

export async function captureCameraImage(
  camera: CameraCaptureHandle,
  sourceFiles: CameraSourceFiles = expoCameraSourceFiles,
): Promise<DeviceImage> {
  const picture = await camera.takePictureAsync({ quality: 1, skipProcessing: false });
  if (!picture) throw new Error('The camera did not return an image');

  let normalized: DeviceImage | undefined;
  let normalizationError: unknown;
  let normalizationFailed = false;

  try {
    normalized = await normalizeDeviceImage(picture);
    return normalized;
  } catch (error) {
    normalizationError = error;
    normalizationFailed = true;
    throw error;
  } finally {
    if (normalized?.uri !== picture.uri) {
      try {
        await sourceFiles.remove(picture.uri);
      } catch (cleanupError) {
        if (normalizationFailed) {
          throw new AggregateError(
            [normalizationError, cleanupError],
            'The camera image could not be prepared or cleaned up',
          );
        }
        throw new Error('The camera source image could not be cleaned up', {
          cause: cleanupError,
        });
      }
    }
  }
}
