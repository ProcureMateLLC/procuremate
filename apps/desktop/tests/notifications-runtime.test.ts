import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  supported: vi.fn(() => true),
  create: vi.fn<(options: unknown) => EventEmitter & { show(): void; close(): void }>(),
  warn: vi.fn(),
}));
vi.mock('electron', () => ({
  Notification: Object.assign(
    function (options: unknown) {
      return mocks.create(options);
    },
    { isSupported: mocks.supported },
  ),
}));
vi.mock('electron-log', () => ({ default: { warn: mocks.warn } }));
import { createDesktopNotifications } from '../src/notifications';

const item = (id: string) => ({ id, title: 'Gloves requested', href: '/requests', readAt: null });
describe('native notification lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());
  it('opens the action in the app, and ignores stale account clicks after sign-out', () => {
    const native = Object.assign(new EventEmitter(), { show: vi.fn(), close: vi.fn() });
    mocks.create.mockReturnValue(native);
    const open = vi.fn();
    const notifications = createDesktopNotifications(
      'https://www.procuremateai.com',
      () => false,
      open,
    );
    notifications.update('org:user', []);
    notifications.update('org:user', [item('new')]);
    expect(native.show).toHaveBeenCalledOnce();
    native.emit('click');
    expect(open).toHaveBeenCalledWith('https://www.procuremateai.com/requests');
    notifications.clear();
    native.emit('click');
    expect(open).toHaveBeenCalledOnce();
    expect(native.close).toHaveBeenCalledOnce();
  });
  it('keeps foreground use quiet and contains native delivery failures', () => {
    const focused = vi.fn(() => true);
    const notifications = createDesktopNotifications(
      'https://www.procuremateai.com',
      focused,
      vi.fn(),
    );
    notifications.update('org:user', []);
    notifications.update('org:user', [item('one')]);
    expect(mocks.create).not.toHaveBeenCalled();
    focused.mockReturnValue(false);
    mocks.create.mockImplementation(() => {
      throw new Error('notifications disabled');
    });
    expect(() => notifications.update('org:user', [item('two')])).not.toThrow();
    expect(mocks.warn).toHaveBeenCalled();
  });
  it.each(['sign-out', 'account change', 'replacement'])(
    'removes a notice from Notification Center after its banner closes on %s',
    (action) => {
      const native = Object.assign(new EventEmitter(), { show: vi.fn(), close: vi.fn() });
      mocks.create.mockReturnValue(native);
      const open = vi.fn();
      const notifications = createDesktopNotifications(
        'https://www.procuremateai.com',
        () => false,
        open,
      );
      notifications.update('org:user', []);
      notifications.update('org:user', [item('one')]);
      // Windows also emits close when a banner moves into Notification Center.
      native.emit('close');
      native.emit('click');
      expect(open).toHaveBeenCalledWith('https://www.procuremateai.com/requests');

      if (action === 'sign-out') notifications.clear();
      else if (action === 'account change') notifications.update('other:user', []);
      else notifications.update('org:user', [item('two'), item('one')]);

      expect(native.close).toHaveBeenCalledOnce();
      if (action !== 'replacement') {
        native.emit('click');
        expect(open).toHaveBeenCalledOnce();
      }
    },
  );
});
