import type { CameraView } from 'expo-camera';
import { act, renderHook } from '@testing-library/react-native';

import { extractVideoFrames, removeCaptureFile } from '../../../lib/device/video-frames';
import { useVideoCapture } from '../use-video-capture';

jest.mock('../../../lib/device/video-frames', () => ({
  extractVideoFrames: jest.fn(),
  removeCaptureFile: jest.fn(),
}));

const frame = {
  uri: 'file:///frame.jpg',
  width: 100,
  height: 100,
  mimeType: 'image/jpeg',
} as const;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(extractVideoFrames).mockResolvedValue([frame]);
});

it('records a bounded clip and stops on release before offering extracted frames', async () => {
  let finish!: (value: { uri: string }) => void;
  const recordAsync = jest.fn(
    () =>
      new Promise<{ uri: string }>((resolve) => {
        finish = resolve;
      }),
  );
  const stopRecording = jest.fn(() => finish({ uri: 'file:///video.mp4' }));
  const { result } = await renderHook(() => useVideoCapture());
  await act(async () => result.current.begin());
  expect(result.current.state).toBe('starting');
  let pending!: Promise<void>;
  await act(async () => {
    pending = result.current.onReady({ recordAsync, stopRecording } as unknown as CameraView);
  });
  expect(recordAsync).toHaveBeenCalledWith({ maxDuration: 12, maxFileSize: 20 * 1024 * 1024 });
  expect(result.current.state).toBe('recording');
  await act(async () => {
    result.current.stop();
    await pending;
  });
  expect(stopRecording).toHaveBeenCalledTimes(1);
  expect(extractVideoFrames).toHaveBeenCalledWith('file:///video.mp4');
  expect(result.current.frames).toEqual([frame]);
  await act(async () => result.current.discard());
  expect(removeCaptureFile).toHaveBeenCalledWith(frame.uri);
  expect(result.current.frames).toEqual([]);
});

it('does not start recording if the finger was released before the camera became ready', async () => {
  const recordAsync = jest.fn();
  const { result } = await renderHook(() => useVideoCapture());
  await act(async () => result.current.begin());
  await act(async () => result.current.stop());
  await act(async () => {
    await result.current.onReady({ recordAsync } as unknown as CameraView);
  });
  expect(recordAsync).not.toHaveBeenCalled();
  expect(result.current.state).toBe('idle');
});

it('makes recording failures recoverable without a fabricated result', async () => {
  const { result } = await renderHook(() => useVideoCapture());
  await act(async () => result.current.begin());
  await act(async () => {
    await result.current.onReady({
      recordAsync: jest.fn().mockRejectedValue(new Error('Camera interrupted')),
    } as unknown as CameraView);
  });
  expect(result.current.error).toBe('Camera interrupted');
  expect(result.current.state).toBe('idle');
  expect(result.current.frames).toEqual([]);
  expect(extractVideoFrames).not.toHaveBeenCalled();
});

it('removes a late recording when the scan screen unmounts', async () => {
  let finish!: (value: { uri: string }) => void;
  const recordAsync = jest.fn(
    () =>
      new Promise<{ uri: string }>((resolve) => {
        finish = resolve;
      }),
  );
  const stopRecording = jest.fn(() => finish({ uri: 'file:///late.mp4' }));
  const { result, unmount } = await renderHook(() => useVideoCapture());
  await act(async () => result.current.begin());
  let pending!: Promise<void>;
  await act(async () => {
    pending = result.current.onReady({ recordAsync, stopRecording } as unknown as CameraView);
  });
  await unmount();
  await pending;
  expect(removeCaptureFile).toHaveBeenCalledWith('file:///late.mp4');
  expect(extractVideoFrames).not.toHaveBeenCalled();
});
