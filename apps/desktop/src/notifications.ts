import { Notification } from 'electron';
import log from 'electron-log';
import { DesktopNotificationFeed } from './notification-feed';

export function createDesktopNotifications(
  appOrigin: string,
  isFocused: () => boolean,
  open: (href: string) => void,
) {
  const feed = new DesktopNotificationFeed(appOrigin);
  let active: Notification | null = null;
  const clear = () => {
    feed.clear();
    active?.close();
    active = null;
  };
  return {
    clear,
    update(scope: unknown, items: unknown): void {
      const changedAccount = typeof scope === 'string' && !feed.isCurrent(scope);
      const notice = feed.update(scope, items);
      if (changedAccount) {
        active?.close();
        active = null;
      }
      if (!notice || typeof scope !== 'string' || isFocused() || !Notification.isSupported())
        return;
      try {
        active?.close();
        const notification = new Notification({
          title: 'ProcureMate',
          body: notice.title,
          silent: true,
        });
        active = notification;
        notification.on('click', () => {
          if (feed.isCurrent(scope)) open(notice.href);
        });
        notification.on('failed', (_event, error) =>
          log.warn('[notifications] native delivery failed', error),
        );
        // Windows emits close when the banner moves into Notification Center.
        // Retain it for clicks and account cleanup until cleared or replaced.
        notification.show();
      } catch (error) {
        log.warn('[notifications] native delivery unavailable', error);
      }
    },
  };
}
