import * as Notifications from 'expo-notifications';

import type { PushNotificationsAdapter } from './push';

export const expoNotificationsAdapter: PushNotificationsAdapter = {
  addPushTokenListener: (listener) => Notifications.addPushTokenListener(listener),
  addResponseListener: (listener) =>
    Notifications.addNotificationResponseReceivedListener(listener),
  clearLastResponse: () => Notifications.clearLastNotificationResponse(),
  getDevicePushToken: () => Notifications.getDevicePushTokenAsync(),
  getLastResponse: () => Notifications.getLastNotificationResponse(),
  getPermission: async () => permissionState(await Notifications.getPermissionsAsync()),
  requestPermission: async () =>
    permissionState(
      await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      }),
    ),
};

function permissionState(
  permission: Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>,
): 'denied' | 'granted' | 'undetermined' {
  if (
    permission.granted ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.AUTHORIZED ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL
  ) {
    return 'granted';
  }
  return permission.ios?.status === Notifications.IosAuthorizationStatus.DENIED
    ? 'denied'
    : 'undetermined';
}
