import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { createVideoPlayer } from 'expo-video';

import type { DeviceImage } from './image-normalization';

/** A short recording yields a few choices, never summed overlapping counts. */
export function videoFrameTimes(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  return [0.15, 0.5, 0.85].map((fraction) => duration * fraction);
}

export function removeCaptureFile(uri: string) {
  const file = new File(uri);
  if (file.exists) file.delete();
}

export async function extractVideoFrames(uri: string): Promise<DeviceImage[]> {
  const player = createVideoPlayer(null);
  const frames: DeviceImage[] = [];
  try {
    await player.replaceAsync({ uri });
    const thumbnails = await player.generateThumbnailsAsync(videoFrameTimes(player.duration), {
      maxWidth: 2048,
      maxHeight: 2048,
    });
    try {
      for (const thumbnail of thumbnails) {
        const context = ImageManipulator.manipulate(thumbnail);
        try {
          const image = await context.renderAsync();
          try {
            const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.82 });
            frames.push({ ...saved, mimeType: 'image/jpeg' });
          } finally {
            image.release();
          }
        } finally {
          context.release();
        }
      }
    } finally {
      for (const thumbnail of thumbnails) thumbnail.release();
    }
    if (frames.length === 0) throw new Error('No clear frames were returned. Try a shelf photo.');
    return frames;
  } catch (error) {
    for (const frame of frames) removeCaptureFile(frame.uri);
    throw error;
  } finally {
    player.release();
    removeCaptureFile(uri);
  }
}
