import * as ImageManipulator from 'expo-image-manipulator';

const MAX_IMAGE_EDGE = 2048;
const JPEG_COMPRESSION = 0.82;

export type DeviceImage = {
  uri: string;
  width: number;
  height: number;
  mimeType: 'image/jpeg';
};

type SourceImage = Pick<DeviceImage, 'uri' | 'width' | 'height'>;

function isValidImage(image: SourceImage): boolean {
  return (
    image.uri.length > 0 &&
    Number.isFinite(image.width) &&
    image.width > 0 &&
    Number.isFinite(image.height) &&
    image.height > 0
  );
}

export async function normalizeDeviceImage(image: SourceImage): Promise<DeviceImage> {
  if (!isValidImage(image)) {
    throw new Error('The selected image could not be prepared');
  }

  const actions: ImageManipulator.Action[] = [];
  if (image.width > MAX_IMAGE_EDGE || image.height > MAX_IMAGE_EDGE) {
    actions.push(
      image.width >= image.height
        ? { resize: { width: MAX_IMAGE_EDGE } }
        : { resize: { height: MAX_IMAGE_EDGE } },
    );
  }

  const normalized = await ImageManipulator.manipulateAsync(image.uri, actions, {
    compress: JPEG_COMPRESSION,
    format: ImageManipulator.SaveFormat.JPEG,
  });

  return {
    uri: normalized.uri,
    width: normalized.width,
    height: normalized.height,
    mimeType: 'image/jpeg',
  };
}
