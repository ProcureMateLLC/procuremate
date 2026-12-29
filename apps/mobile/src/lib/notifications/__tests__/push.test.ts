import { MOBILE_NEEDS_REVIEW_URL } from '@procuremate/shared-types';
import { Platform } from 'react-native';

import { parseMobileUrl } from '../../navigation/deep-link';
import {
  startIosPushRuntime,
  unregisterCurrentIosDevice,
  type PushNotificationsAdapter,
} from '../push';

const token = '0123456789abcdef0123456789abcdef';
// The exact string the server's APNs dispatch sends — using the shared
// constant here (not a fixture the store would reject) keeps this suite from
// green-lighting a route the real allowlist refuses.
const route = MOBILE_NEEDS_REVIEW_URL;

beforeAll(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
});

it('requests permission, registers the native APNs token, and stages a cold-start route', async () => {
  const harness = adapter({
    permission: 'undetermined',
    requestedPermission: 'granted',
    lastResponse: response(route),
  });
  const register = jest.fn(() => Promise.resolve({ registered: true }));
  const stageRoute = jest.fn(() => Promise.resolve(true));
  const controller = startIosPushRuntime({ register, stageRoute }, harness.value);

  await controller.ready;

  expect(harness.requestPermission).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledWith(token);
  expect(stageRoute).toHaveBeenCalledWith(route);
  expect(harness.clearLastResponse).toHaveBeenCalledTimes(1);
  controller.remove();
  expect(harness.removeToken).toHaveBeenCalledTimes(1);
  expect(harness.removeResponse).toHaveBeenCalledTimes(1);
});

it('registers token rotations and stages foreground notification responses', async () => {
  const harness = adapter();
  const register = jest.fn(() => Promise.resolve());
  const stageRoute = jest.fn(() => Promise.resolve(true));
  const controller = startIosPushRuntime({ register, stageRoute }, harness.value);
  await controller.ready;

  harness.emitToken({ type: 'ios', data: `${token}aa` });
  harness.emitResponse(response(route));
  await Promise.resolve();

  expect(register).toHaveBeenLastCalledWith(`${token}aa`);
  expect(stageRoute).toHaveBeenCalledWith(route);
  controller.remove();
});

it('deregisters the current APNs token while the session is still authenticated', async () => {
  const harness = adapter();
  const unregister = jest.fn(() => Promise.resolve({ unregistered: true }));

  await unregisterCurrentIosDevice(harness.value, unregister);

  expect(unregister).toHaveBeenCalledWith(token);
});

// The cross-seam pin: the push deep link must clear the client's own URL
// allowlist and land on the inventory list narrowed to items holding changes.
// Each side's unit tests mock the other half, so this is the one assertion
// that fails if either side rewords the contract.
it('resolves the shared needs-review push link through the real allowlist', () => {
  expect(parseMobileUrl(MOBILE_NEEDS_REVIEW_URL)).toEqual({
    screen: 'track',
    filter: 'needs_review',
  });
});

// A raw APNs push (our dispatch talks to Apple directly) surfaces custom keys
// on the trigger payload, not content.data.
it('stages a route carried on the raw APNs trigger payload', async () => {
  const harness = adapter({
    lastResponse: {
      notification: {
        request: { content: {}, trigger: { payload: { route, aps: {} } } },
      },
    },
  });
  const stageRoute = jest.fn(() => Promise.resolve(true));
  const controller = startIosPushRuntime(
    { register: jest.fn(() => Promise.resolve()), stageRoute },
    harness.value,
  );
  await controller.ready;

  expect(stageRoute).toHaveBeenCalledWith(route);
  expect(harness.clearLastResponse).toHaveBeenCalledTimes(1);
  controller.remove();
});

type TestNotificationResponse = Readonly<{
  notification: {
    request: {
      content: { data?: Record<string, unknown> };
      trigger?: { payload?: Record<string, unknown> };
    };
  };
}>;

function response(value: string): TestNotificationResponse {
  return { notification: { request: { content: { data: { route: value } } } } };
}

function adapter(
  options: Readonly<{
    lastResponse?: TestNotificationResponse | null;
    permission?: 'denied' | 'granted' | 'undetermined';
    requestedPermission?: 'denied' | 'granted' | 'undetermined';
  }> = {},
) {
  let tokenListener: ((value: { type: string; data: unknown }) => void) | undefined;
  let responseListener: ((value: TestNotificationResponse) => void) | undefined;
  const removeToken = jest.fn();
  const removeResponse = jest.fn();
  const clearLastResponse = jest.fn();
  const getDevicePushToken = jest.fn(() => Promise.resolve({ type: 'ios', data: token }));
  const requestPermission = jest.fn(() =>
    Promise.resolve(options.requestedPermission ?? 'granted'),
  );
  const value: PushNotificationsAdapter = {
    addPushTokenListener: (listener) => {
      tokenListener = listener;
      return { remove: removeToken };
    },
    addResponseListener: (listener) => {
      responseListener = listener;
      return { remove: removeResponse };
    },
    clearLastResponse,
    getDevicePushToken,
    getLastResponse: () => options.lastResponse ?? null,
    getPermission: () => Promise.resolve(options.permission ?? 'granted'),
    requestPermission,
  };
  return {
    clearLastResponse,
    emitResponse: (value: TestNotificationResponse) => responseListener?.(value),
    emitToken: (value: { type: string; data: unknown }) => tokenListener?.(value),
    getDevicePushToken,
    removeResponse,
    removeToken,
    requestPermission,
    value,
  };
}
