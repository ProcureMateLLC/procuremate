import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WatchedAreaEditor } from '../watched-area-editor';
afterEach(() => vi.unstubAllGlobals());
it('keeps the outline available after a failed save', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Try again' } }),
    }),
  );
  const done = vi.fn();
  render(
    <WatchedAreaEditor
      cameraId="camera"
      imageUrl="sample"
      box={{ x: 0.1, y: 0.1, width: 0.7, height: 0.7 }}
      setBox={vi.fn()}
      onDone={done}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save watched area' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
  expect(done).not.toHaveBeenCalled();
});
it('saves the selected area before closing', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
  vi.stubGlobal('fetch', fetcher);
  const done = vi.fn();
  const box = { x: 0.1, y: 0.1, width: 0.7, height: 0.7 };
  render(
    <WatchedAreaEditor
      cameraId="camera"
      imageUrl="sample"
      box={box}
      setBox={vi.fn()}
      onDone={done}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save watched area' }));
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenCalledWith(
    '/api/ui/cameras/monitoring-area',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ camera_id: 'camera', bounding_box: box }),
    }),
  );
});
