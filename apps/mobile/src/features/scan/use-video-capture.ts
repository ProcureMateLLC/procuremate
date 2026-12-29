import type { CameraView } from 'expo-camera';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { DeviceImage } from '../../lib/device/image-normalization';
import { extractVideoFrames, removeCaptureFile } from '../../lib/device/video-frames';

export function useVideoCapture() {
  const [state, setState] = useState<'idle' | 'starting' | 'recording' | 'processing'>('idle');
  const [frames, setFrames] = useState<readonly DeviceImage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const held = useRef(false);
  const active = useRef<CameraView | null>(null);
  const mounted = useRef(true);
  const savedFrames = useRef<readonly DeviceImage[]>([]);

  const discard = useCallback(() => {
    for (const frame of savedFrames.current) removeCaptureFile(frame.uri);
    savedFrames.current = [];
    setFrames([]);
  }, []);

  const stop = useCallback(() => {
    held.current = false;
    if (active.current) active.current.stopRecording();
    else setState('idle');
  }, []);

  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') stop();
    });
    return () => {
      mounted.current = false;
      held.current = false;
      active.current?.stopRecording();
      subscription.remove();
      for (const frame of savedFrames.current) removeCaptureFile(frame.uri);
    };
  }, [stop]);

  useEffect(() => {
    if (state !== 'recording') return;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [state]);

  const begin = () => {
    if (active.current || held.current) return;
    held.current = true;
    setError(null);
    setSeconds(0);
    setState('starting');
  };

  const onReady = async (camera: CameraView) => {
    if (!held.current || active.current) return;
    active.current = camera;
    setState('recording');
    try {
      const recording = await camera.recordAsync({
        maxDuration: 12,
        maxFileSize: 20 * 1024 * 1024,
      });
      if (!recording) throw new Error('Recording did not finish. Hold longer or take a photo.');
      if (!mounted.current) {
        removeCaptureFile(recording.uri);
        return;
      }
      setState('processing');
      const result = await extractVideoFrames(recording.uri);
      if (!mounted.current) {
        for (const frame of result) removeCaptureFile(frame.uri);
        return;
      }
      savedFrames.current = result;
      setFrames(result);
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error ? caught.message : 'Recording did not finish. Try a photo.',
        );
    } finally {
      active.current = null;
      held.current = false;
      if (mounted.current) setState('idle');
    }
  };

  return { state, frames, error, seconds, begin, stop, onReady, discard };
}
