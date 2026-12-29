import { notifyManager } from '@tanstack/react-query';

import { flushQueryNotificationActs, notifyWithinAct } from './src/test/query-notification-act';

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  ...jest.requireActual('react-native-safe-area-context/jest/mock').default,
}));

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

notifyManager.setNotifyFunction(notifyWithinAct);

afterEach(async () => {
  await flushQueryNotificationActs();
});
