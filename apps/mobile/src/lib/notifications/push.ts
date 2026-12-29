import { Platform } from 'react-native';

import { registerIosDeviceToken, unregisterIosDeviceToken } from '../api/device-token';

type Subscription = Readonly<{ remove: () => void }>;
type PushToken = Readonly<{ data: unknown; type: string }>;
type NotificationResponse = Readonly<{
  notification: Readonly<{
    request: Readonly<{
      content: Readonly<{ data?: Record<string, unknown> }>;
      // Raw APNs (our dispatch goes straight to Apple, no Expo push service)
      // surfaces custom payload keys on the trigger, not content.data. Typed
      // `unknown` so every variant of expo's trigger union stays assignable;
      // the parse narrows it at runtime.
      trigger?: unknown;
    }>;
  }>;
}>;
type PermissionState = 'denied' | 'granted' | 'undetermined';

export type PushNotificationsAdapter = Readonly<{
  addPushTokenListener: (listener: (token: PushToken) => void) => Subscription;
  addResponseListener: (listener: (response: NotificationResponse) => void) => Subscription;
  clearLastResponse: () => void;
  getDevicePushToken: () => Promise<PushToken>;
  getLastResponse: () => NotificationResponse | null;
  getPermission: () => Promise<PermissionState>;
  requestPermission: () => Promise<PermissionState>;
}>;

export type IosPushRuntime = Readonly<{
  register: (token: string) => Promise<unknown>;
  stageRoute: (route: string) => Promise<boolean>;
}>;

export async function unregisterCurrentIosDevice(
  adapter?: PushNotificationsAdapter,
  unregister: (token: string) => Promise<unknown> = unregisterIosDeviceToken,
): Promise<void> {
  if (Platform.OS !== 'ios') return;
  const notifications = adapter ?? (await loadExpoNotificationsAdapter());
  if ((await notifications.getPermission()) !== 'granted') return;
  const token = parseIosToken(await notifications.getDevicePushToken());
  if (token !== null) await unregister(token);
}

export function startIosPushRuntime(
  runtime: IosPushRuntime,
  adapter?: PushNotificationsAdapter,
): Readonly<{ remove: () => void; ready: Promise<void> }> {
  if (Platform.OS !== 'ios') return { remove: () => undefined, ready: Promise.resolve() };
  let active = true;
  let started: Readonly<{ remove: () => void; ready: Promise<void> }> | null = null;
  const ready = (async () => {
    const notifications = adapter ?? (await loadExpoNotificationsAdapter());
    if (!active) return;
    started = startResolvedIosPushRuntime(runtime, notifications);
    await started.ready;
  })();

  return {
    ready,
    remove: () => {
      active = false;
      started?.remove();
    },
  };
}

function startResolvedIosPushRuntime(
  runtime: IosPushRuntime,
  adapter: PushNotificationsAdapter,
): Readonly<{ remove: () => void; ready: Promise<void> }> {
  let active = true;
  const handleToken = (value: PushToken) => {
    const token = parseIosToken(value);
    if (token !== null) void runtime.register(token).catch(() => undefined);
  };
  const handleResponse = (response: NotificationResponse) => {
    const route = parseNotificationRoute(response);
    if (route !== null) void runtime.stageRoute(route).catch(() => undefined);
  };
  const tokenSubscription = adapter.addPushTokenListener(handleToken);
  const responseSubscription = adapter.addResponseListener(handleResponse);
  const ready = (async () => {
    const lastResponse = adapter.getLastResponse();
    if (lastResponse !== null) {
      const route = parseNotificationRoute(lastResponse);
      if (route !== null && (await runtime.stageRoute(route))) adapter.clearLastResponse();
    }
    if (!(await ensurePermission(adapter)) || !active) return;
    const token = parseIosToken(await adapter.getDevicePushToken());
    if (active && token !== null) await runtime.register(token);
  })();

  return {
    ready,
    remove: () => {
      active = false;
      tokenSubscription.remove();
      responseSubscription.remove();
    },
  };
}

function parseIosToken(value: PushToken): string | null {
  if (value.type !== 'ios' || typeof value.data !== 'string') return null;
  const token = value.data.trim();
  return token.length >= 16 && token.length <= 4096 ? token : null;
}

function parseNotificationRoute(response: NotificationResponse): string | null {
  // content.data first (Expo-delivered pushes), then the raw APNs trigger
  // payload (our dispatch talks to Apple directly, so the custom `route` key
  // lands there). The staged value still has to clear the URL allowlist —
  // this only decides where to look, never what to trust.
  const { request } = response.notification;
  const route = request.content.data?.route ?? triggerPayload(request.trigger)?.route;
  return typeof route === 'string' && route.trim() !== '' ? route : null;
}

function triggerPayload(trigger: unknown): Record<string, unknown> | undefined {
  if (typeof trigger !== 'object' || trigger === null || !('payload' in trigger)) {
    return undefined;
  }
  const { payload } = trigger as { payload?: unknown };
  return typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)
    : undefined;
}

async function ensurePermission(adapter: PushNotificationsAdapter): Promise<boolean> {
  const current = await adapter.getPermission();
  if (current === 'granted') return true;
  if (current === 'denied') return false;
  return (await adapter.requestPermission()) === 'granted';
}

let adapterPromise: Promise<PushNotificationsAdapter> | null = null;

function loadExpoNotificationsAdapter(): Promise<PushNotificationsAdapter> {
  adapterPromise ??= import('./expo-adapter').then((module) => module.expoNotificationsAdapter);
  return adapterPromise;
}

export const defaultIosPushRuntime: IosPushRuntime = {
  register: registerIosDeviceToken,
  stageRoute: async (route) => {
    const { pendingNativeIntentStore } = await import('../navigation/native-intent');
    return pendingNativeIntentStore.stage(route);
  },
};
