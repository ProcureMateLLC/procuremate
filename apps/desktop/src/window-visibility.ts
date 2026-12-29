/**
 * Tells the product page whether its window is on screen.
 *
 * The window keeps background throttling off so the bell keeps polling from the tray,
 * and Electron then reports the page as visible even while the window is minimized
 * or hidden. Pages that poll only for someone looking at them (the camera activity
 * feed, the camera pages' timed refresh) pause on this instead.
 *
 * Only the window's own show, hide, minimize and restore events decide. macOS can
 * answer `isVisible()` false for a window that is merely covered by others, and a
 * covered window can still be in view on another screen, so covered is shown.
 */

/** The part of Electron's `BrowserWindow` this module uses. */
export interface VisibilityWindow {
  isVisible(): boolean;
  isMinimized(): boolean;
  on(event: 'show' | 'hide' | 'minimize' | 'restore', listener: () => void): unknown;
}

export interface WindowVisibility {
  /** Shown means not hidden and not minimized. */
  shown(): boolean;
}

/** Calls `publish` each time the window goes on or off screen, never for a repeat. */
export function watchWindowVisibility(
  window: VisibilityWindow,
  publish: (shown: boolean) => void,
): WindowVisibility {
  let visible = window.isVisible();
  let minimized = window.isMinimized();
  let shown = visible && !minimized;
  const update = () => {
    const next = visible && !minimized;
    if (next === shown) return;
    shown = next;
    publish(next);
  };
  window.on('show', () => {
    visible = true;
    update();
  });
  window.on('hide', () => {
    visible = false;
    update();
  });
  window.on('minimize', () => {
    minimized = true;
    update();
  });
  window.on('restore', () => {
    minimized = false;
    update();
  });
  return { shown: () => shown };
}
