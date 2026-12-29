import * as ImageManipulator from 'expo-image-manipulator';

import { normalizeDeviceImage } from '../image-normalization';

jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: jest.fn(),
  SaveFormat: { JPEG: 'jpeg' },
}));

const manipulateAsync = jest.mocked(ImageManipulator.manipulateAsync);

beforeEach(() => {
  jest.clearAllMocks();
});

it('does not upscale an image that is already inside the capture bound', async () => {
  manipulateAsync.mockResolvedValue({
    uri: 'file:///private/normalized.jpg',
    width: 800,
    height: 600,
  });

  await expect(
    normalizeDeviceImage({
      uri: 'file:///private/source.png',
      width: 800,
      height: 600,
    }),
  ).resolves.toEqual({
    uri: 'file:///private/normalized.jpg',
    width: 800,
    height: 600,
    mimeType: 'image/jpeg',
  });
  expect(manipulateAsync).toHaveBeenCalledWith('file:///private/source.png', [], {
    compress: 0.82,
    format: 'jpeg',
  });
});

it.each([
  { uri: '', width: 800, height: 600 },
  { uri: 'file:///private/source.png', width: 0, height: 600 },
  { uri: 'file:///private/source.png', width: 800, height: Number.NaN },
])('rejects malformed image metadata before native manipulation', async (image) => {
  await expect(normalizeDeviceImage(image)).rejects.toThrow(
    'The selected image could not be prepared',
  );
  expect(manipulateAsync).not.toHaveBeenCalled();
});
