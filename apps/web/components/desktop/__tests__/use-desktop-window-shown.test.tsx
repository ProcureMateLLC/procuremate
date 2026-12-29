import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElectronAPI } from '@/lib/platform';
import { useDesktopWindowShown } from '../use-desktop-window-shown';

afterEach(() => {
  delete window.electronAPI;
});

describe('useDesktopWindowShown', () => {
  it('answers shown in a browser, where page visibility decides', () => {
    const { result } = renderHook(() => useDesktopWindowShown());
    expect(result.current).toBe(true);
  });

  it('answers shown for a Desktop from before the window could say', () => {
    window.electronAPI = { platform: 'win32' } as unknown as ElectronAPI;
    const { result } = renderHook(() => useDesktopWindowShown());
    expect(result.current).toBe(true);
  });

  it('follows a Desktop window that says, from its first answer, and stops listening on unmount', () => {
    let report!: (shown: boolean) => void;
    const unsubscribe = vi.fn();
    window.electronAPI = {
      platform: 'win32',
      onWindowVisibility: vi.fn((callback: (shown: boolean) => void) => {
        report = callback;
        return unsubscribe;
      }),
    } as unknown as ElectronAPI;
    const { result, unmount } = renderHook(() => useDesktopWindowShown());

    // Unknown until Desktop answers, so a window that starts in the tray reads nothing.
    expect(result.current).toBeNull();
    act(() => report(false));
    expect(result.current).toBe(false);
    act(() => report(true));
    expect(result.current).toBe(true);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
