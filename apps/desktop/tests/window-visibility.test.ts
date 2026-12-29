import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { watchWindowVisibility, type VisibilityWindow } from '../src/window-visibility';

type WindowEvent = 'show' | 'hide' | 'minimize' | 'restore';

/** Like Electron, a window's state has already changed when its event fires. */
class FakeWindow implements VisibilityWindow {
  private readonly listeners = new Map<WindowEvent, (() => void)[]>();

  constructor(
    public visible: boolean,
    public minimized = false,
  ) {}

  isVisible(): boolean {
    return this.visible;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  on(event: WindowEvent, listener: () => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: WindowEvent): void {
    if (event === 'show') this.visible = true;
    if (event === 'hide') this.visible = false;
    if (event === 'minimize') this.minimized = true;
    if (event === 'restore') this.minimized = false;
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

describe('watchWindowVisibility', () => {
  it('starts from the window it is given: one created hidden is not shown until it shows', () => {
    const window = new FakeWindow(false);
    const publish = vi.fn();
    const visibility = watchWindowVisibility(window, publish);

    expect(visibility.shown()).toBe(false);
    window.emit('show');
    expect(publish.mock.calls).toEqual([[true]]);
    expect(visibility.shown()).toBe(true);
  });

  it('tells the page when the window is minimized or hidden in the tray, and when it is back', () => {
    const window = new FakeWindow(true);
    const publish = vi.fn();
    const visibility = watchWindowVisibility(window, publish);

    window.emit('minimize');
    window.emit('restore');
    window.emit('hide');
    expect(visibility.shown()).toBe(false);
    window.emit('show');

    expect(publish.mock.calls).toEqual([[false], [true], [false], [true]]);
  });

  it('says nothing when nothing changed', () => {
    const window = new FakeWindow(true);
    const publish = vi.fn();
    watchWindowVisibility(window, publish);

    window.emit('show');
    window.emit('restore');
    window.emit('hide');
    // Minimized while already in the tray, then restored there: still hidden.
    window.emit('minimize');
    window.emit('restore');
    window.emit('hide');

    expect(publish.mock.calls).toEqual([[false]]);
  });

  it('never treats a window covered by other windows as hidden', () => {
    const window = new FakeWindow(true);
    const publish = vi.fn();
    const visibility = watchWindowVisibility(window, publish);

    // macOS can answer isVisible() false for a window that is only covered.
    window.visible = false;
    expect(visibility.shown()).toBe(true);
    window.emit('minimize');
    window.minimized = false;
    window.emit('restore');

    expect(publish.mock.calls).toEqual([[false], [true]]);
    expect(visibility.shown()).toBe(true);
  });
});

describe('Desktop window visibility wiring', () => {
  const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');

  function section(start: string, end: string): string {
    const from = mainSource.indexOf(start);
    expect(from).toBeGreaterThanOrEqual(0);
    const to = mainSource.indexOf(end, from + start.length);
    expect(to).toBeGreaterThan(from);
    return mainSource.slice(from, to);
  }

  it('watches every product window and tells only the trusted product page', () => {
    expect(mainSource.match(/watchWindowVisibility\(/g)).toHaveLength(1);
    const create = section('function createWindow(', '\n}\n');
    expect(create).toContain('watchWindowVisibility(window,');
    const publish = section('function publishWindowVisibility(', '\n}\n');
    expect(publish).toContain('isTrustedIpcSender(window.webContents.getURL(), APP_ORIGIN)');
    expect(publish).toContain("window.webContents.send('window:visibility', shown)");
  });

  it('answers the page’s own question only after the usual sender check', () => {
    const handler = section("ipcMain.handle('window:visibility'", '\n  });');
    expect(handler).toContain('authorize(event);');
  });

  it('keeps background throttling off, so the bell still polls from the tray', () => {
    expect(section('function createWindow(', '\n}\n')).toContain('backgroundThrottling: false');
  });
});
