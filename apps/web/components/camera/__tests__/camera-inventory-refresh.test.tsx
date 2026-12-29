import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronAPI } from '@/lib/platform';

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }));

import { CameraInventoryRefresh } from '../camera-inventory-refresh';

describe('CameraInventoryRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refreshMock.mockReset();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  afterEach(() => vi.useRealTimers());

  it('refreshes active camera inventory screens and stops after unmount', async () => {
    const view = render(<CameraInventoryRefresh snapshotAt={1_000} />);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(refreshMock).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it('pauses hidden tabs and refreshes when the user returns', async () => {
    render(<CameraInventoryRefresh snapshotAt={1_000} />);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(refreshMock).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes when the desktop window regains focus after camera setup', async () => {
    const view = render(<CameraInventoryRefresh snapshotAt={1_000} />);
    await act(() => window.dispatchEvent(new Event('focus')));
    expect(refreshMock).toHaveBeenCalledOnce();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await act(() => window.dispatchEvent(new Event('focus')));
    expect(refreshMock).toHaveBeenCalledOnce();
    view.unmount();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('focus'));
    expect(refreshMock).toHaveBeenCalledOnce();
  });

  it('labels the retained status as offline instead of presenting it as current', async () => {
    render(<CameraInventoryRefresh snapshotAt={1_000} />);
    expect(screen.queryByRole('status')).toBeNull();

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await act(() => window.dispatchEvent(new Event('offline')));
    expect(screen.getByRole('status')).toHaveTextContent(/you're offline/i);
    expect(screen.getByRole('status')).toHaveTextContent(/last loaded/i);
    await act(() => vi.advanceTimersByTimeAsync(45_000));
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('keeps the warning after reconnect until a newer server snapshot arrives', async () => {
    const view = render(<CameraInventoryRefresh snapshotAt={1_000} />);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await act(() => window.dispatchEvent(new Event('offline')));
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await act(() => window.dispatchEvent(new Event('online')));

    expect(refreshMock).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(/checking.*latest/i);
    view.rerender(<CameraInventoryRefresh snapshotAt={1_000} />);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole('status')).toHaveTextContent(/last loaded/i);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(refreshMock).toHaveBeenCalledTimes(3);

    view.rerender(<CameraInventoryRefresh snapshotAt={999} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    view.rerender(<CameraInventoryRefresh snapshotAt={1_001} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('warns when an already loaded page mounts offline', () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(<CameraInventoryRefresh snapshotAt={1_000} />);
    expect(screen.getByRole('status')).toHaveTextContent(/you're offline/i);
    expect(refreshMock).not.toHaveBeenCalled();
  });

  describe('in a Desktop window that says when it is on screen', () => {
    let report!: (shown: boolean) => void;
    const unsubscribe = vi.fn();
    beforeEach(() => {
      unsubscribe.mockClear();
      window.electronAPI = {
        platform: 'win32',
        onWindowVisibility: vi.fn((callback: (shown: boolean) => void) => {
          report = callback;
          return unsubscribe;
        }),
      } as unknown as ElectronAPI;
    });
    afterEach(() => {
      delete window.electronAPI;
    });

    it('does not refresh while the window is minimized or in the tray, and refreshes at once when it is back', async () => {
      const view = render(<CameraInventoryRefresh snapshotAt={1_000} />);
      act(() => report(true));
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(refreshMock).toHaveBeenCalledOnce();

      // Desktop keeps the page "visible" while hidden; only the window's word pauses it.
      act(() => report(false));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await act(() => window.dispatchEvent(new Event('focus')));
      expect(refreshMock).toHaveBeenCalledOnce();

      act(() => report(true));
      expect(refreshMock).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(refreshMock).toHaveBeenCalledTimes(3);
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('does not refresh before the window first says it is on screen', async () => {
      render(<CameraInventoryRefresh snapshotAt={1_000} />);
      await act(() => window.dispatchEvent(new Event('focus')));
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(refreshMock).not.toHaveBeenCalled();
      // A window that starts in the tray stays quiet there.
      act(() => report(false));
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(refreshMock).not.toHaveBeenCalled();
    });
  });

  it('does not accept an offline server update as proof of a later reconnect', async () => {
    const view = render(<CameraInventoryRefresh snapshotAt={1_000} />);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await act(() => window.dispatchEvent(new Event('offline')));
    view.rerender(<CameraInventoryRefresh snapshotAt={2_000} />);
    expect(screen.getByRole('status')).toHaveTextContent(/you're offline/i);

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await act(() => window.dispatchEvent(new Event('online')));
    expect(screen.getByRole('status')).toHaveTextContent(/checking.*latest/i);
    view.rerender(<CameraInventoryRefresh snapshotAt={2_001} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
